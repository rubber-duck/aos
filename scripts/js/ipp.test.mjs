import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdtemp,
  readFile,
  readdir,
  mkdir,
  writeFile,
  rm,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { chromium } from "@playwright/test";
import { host, connect } from "./semantic-transport.mjs";
import { upload } from "../../runtime/browser/streams.mjs";
import { sdkPackage } from "../ipp-sdk.mjs";

const ipp = resolve(process.env.IPP_ROOT ?? "../ipp");
async function sourcePackage(directory) {
  const manifest = JSON.parse(
      await readFile(join(directory, "package.json"), "utf8"),
    ),
    modules = {};
  for (const name of await readdir(directory))
    if (name.endsWith(".ts"))
      modules[`./${name}`] = await readFile(join(directory, name), "utf8");
  return { manifest, modules };
}
async function publish(peer, pkg) {
  const text = JSON.stringify(pkg);
  if (text.length < 16000)
    return peer.call("/js/_packages", "packages.publish", { package: pkg });
  const nativeName = (name) => name.replace(/^\/remote(?=\/)/, "/js");
  const call = (to, type, payload = {}) =>
    peer.call(to, type, {
      ...payload,
      ...(payload.name ? { name: nativeName(payload.name) } : {}),
    });
  call.nativeName = nativeName;
  const ref = await upload(call, "/js", new TextEncoder().encode(text));
  return call("/js/_packages", "packages.publish", {
    stream: { name: nativeName(ref.name) },
  });
}
async function ippHost() {
  const child = spawn(
    join(ipp, "target/integration-artifacts/native/ipp-server"),
    ["--bind", "127.0.0.1:0"],
    { cwd: ipp, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (bytes) => {
    stderr += bytes;
  });
  const ready = await new Promise((yes, no) => {
    const timer = setTimeout(() => {
      child.kill();
      no(new Error(`IPP startup timeout: ${stderr}`));
    }, 10000);
    createInterface({ input: child.stdout }).on("line", (line) => {
      try {
        const value = JSON.parse(line);
        if (value.event === "ready") {
          clearTimeout(timer);
          yes(value);
        }
      } catch {}
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      no(error);
    });
    child.once("exit", () => {
      clearTimeout(timer);
      no(new Error(`IPP exited: ${stderr}`));
    });
  });
  return {
    url: ready.url,
    async close() {
      if (child.exitCode === null && child.signalCode === null) {
        const done = new Promise((r) => child.once("exit", r));
        child.kill();
        await done;
      }
    },
  };
}
async function staticServer() {
  const server = createServer(async (req, res) => {
    const path = resolve(`.${decodeURIComponent(req.url.split("?")[0])}`);
    if (
      !path.startsWith(`${process.cwd()}/runtime/browser/`) &&
      !path.startsWith(`${process.cwd()}/work/browser/`)
    ) {
      res.setHeader("Content-Type", "text/html");
      res.end(
        "<!doctype html><title>AOS browser IPP integration</title><body>Two AOS hosts with an IPP desktop</body>",
      );
      return;
    }
    try {
      res.setHeader(
        "Content-Type",
        path.endsWith(".wasm") ? "application/wasm" : "text/javascript",
      );
      res.end(await readFile(path));
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return server;
}
const until = async (action, predicate) => {
  const end = Date.now() + 20000;
  let last;
  while (Date.now() < end) {
    try {
      last = await action();
      if (predicate(last)) return last;
    } catch (error) {
      last = String(error);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Condition not reached: ${JSON.stringify(last)}`);
};

test("IPP desktop and agent-created UI: native and browser actors, bidirectional messages and retained reload", {
  timeout: 360000,
}, async () => {
  const state = await mkdtemp(join(tmpdir(), "aos-ipp-worlds-"));
  const evidence = resolve("work/ipp-integration");
  await mkdir(evidence, { recursive: true });
  const report = [];
  let native, peer, ippRuntime, sdkHost, browser, server, page;
  try {
    native = await host([
      "js",
      "--state",
      state,
      "--root",
      process.cwd(),
      "--mode",
      "serve-fixture",
    ]);
    peer = await connect(native.endpoint);
    ippRuntime = await ippHost();
    const sdk = await import(
      pathToFileURL(
        join(ipp, "dist/target/integration-artifacts/client/generated.js"),
      )
    );
    sdkHost = await sdk.IppHostClient.connectWebSocket(ippRuntime.url);
    await publish(
      peer,
      await sdkPackage(join(ipp, "target/integration-artifacts/client")),
    );
    const ui = await sourcePackage("scripts/js/fixtures/ipp/ui");
    for (const directory of ["desktop", "agent"])
      await publish(
        peer,
        await sourcePackage(`scripts/js/fixtures/ipp/${directory}`),
      );
    await publish(peer, ui);
    await peer.call("/js/_packages", "packages.spawn", {
      name: "@demo/desktop",
      version: "1.0.0",
      address: "/js/desktop",
      options: { url: ippRuntime.url },
    });
    const desktopInfo = await peer.call("/js/desktop", "world.info");
    const desktop = await sdkHost.openWorld({
      id: BigInt(desktopInfo.world.id),
      incarnation: BigInt(desktopInfo.world.incarnation),
    });
    const snapshot = async (world) =>
      JSON.parse(
        JSON.stringify(await world.inspect(), (_, value) =>
          typeof value === "bigint" ? String(value) : value,
        ),
      );
    server = await staticServer();
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage();
    page.on("pageerror", (error) => console.error("browser:", error));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.evaluate(
      async ({ endpoint, bridge }) => {
        const { BrowserHost } = await import("/runtime/browser/host.mjs");
        window.aos = await BrowserHost.create({
          wasmModule: "/work/browser/aos_browser.js",
          namespace: "/web",
          bridge,
          storage: `ipp-${Date.now()}`,
          trustedActors: true,
          trustedPeers: true,
          packageHost: "/native",
        });
        await window.aos.connect(endpoint, "/native");
      },
      {
        endpoint: native.endpoint,
        bridge: await readFile("runtime/js/actor.js", "utf8"),
      },
    );
    for (const platform of ["native", "browser"]) {
      const uiHost = platform === "native" ? "/js" : "/web";
      const uiAddress = `${uiHost}/agent-${platform}/ui`;
      const agent = `/js/agent-${platform}`;
      await peer.call("/js/_packages", "packages.spawn", {
        name: "@demo/ui-agent",
        version: "1.0.0",
        address: agent,
      });
      // Native namespace translation is deliberately one hop: the native peer
      // sees /web directly; our controller asks the agent, not a second relay.
      const created = await peer.call(agent, "ui.create", {
        host: uiHost,
        url: ippRuntime.url,
        socketService:
          platform === "native" ? "/js/os/websocket" : "/native/os/websocket",
        desktop: platform === "native" ? "/js/desktop" : "/native/desktop",
      });
      const callUi =
        platform === "native"
          ? (type, payload = {}) => peer.call(uiAddress, type, payload)
          : (type, payload = {}) =>
              page.evaluate(
                ({ address, type, payload }) =>
                  window.aos.call(address, type, payload),
                { address: uiAddress, type, payload },
              );
      const before = await callUi("world.info");
      assert.ok(before.attachment.receipt);
      const world = await sdkHost.openWorld({
        id: BigInt(before.world.id),
        incarnation: BigInt(before.world.incarnation),
      });
      const initial = await snapshot(world);
      await peer.call(agent, "ui.change", { text: "Agent message 🌍" });
      const changed = await snapshot(world);
      assert.match(
        changed.entities
          .find((e) => e.metadata.symbolicId === "title")
          .components.find((c) => c.component === sdk.CanvasText.id).fields
          .text,
        /Agent message 🌍/,
      );
      const input = initial.entities.find(
          (e) => e.metadata.symbolicId === "input",
        ),
        button = initial.entities.find(
          (e) => e.metadata.symbolicId === "submit",
        );
      const lifetime = async (entity, component) => {
        const watch = await world.watchLifecycle(
          [
            {
              target: {
                kind: "component",
                entity: BigInt(entity.id),
                component,
              },
              kinds: 8,
            },
          ],
          () => {},
        );
        const lifetime = watch.baselines[0]?.lifetime;
        await watch.remove();
        assert.equal(lifetime.kind, "component");
        return lifetime.incarnation;
      };
      const buttonIncarnation = await lifetime(button, sdk.GuiButton.id);
      const action = async (entity, component, value) => {
        const incarnation = await lifetime(entity, component);
        const result = await world.batch([
          {
            kind: "guiAction",
            entity: { kind: "handle", id: BigInt(entity.id) },
            component,
            incarnation,
            action: value,
          },
        ]);
        assert.equal(
          result.ok,
          true,
          JSON.stringify(result, (_, v) =>
            typeof v === "bigint" ? String(v) : v,
          ),
        );
      };
      await action(input, sdk.GuiTextInput.id, {
        kind: "text",
        value: "User draft ✓",
      });
      await action(button, sdk.GuiButton.id, { kind: "press" });
      await until(
        () => peer.call(agent, "get-state"),
        (value) => value.state.text === "User draft ✓",
      );
      await until(
        () => peer.call(agent, "get-state"),
        (value) => value.state.stateChanges > 0 && value.state.eventCount > 0,
      );
      const oldDesktop = await snapshot(desktop);
      // Publish compatible code while the actor retains its old pinned graph.
      if (platform === "native") {
        const next = structuredClone(ui);
        next.manifest.version = "1.1.0";
        next.modules["./index.ts"] = next.modules["./index.ts"].replace(
          /const revision\s*=\s*"v1"/,
          'const revision:string="v2"',
        );
        await publish(peer, next);
      }
      assert.equal(
        (await callUi("ui.set", { text: "Before reload" })).revision,
        "v1",
      );
      await action(input, sdk.GuiTextInput.id, {
        kind: "text",
        value: "Unsubmitted draft ✓",
      });
      const describeUi =
        platform === "native"
          ? () =>
              peer.call("/js/_registry", "registry.describe", {
                address: uiAddress,
              })
          : () =>
              page.evaluate(() =>
                window.aos.call("/web/_registry", "registry.describe", {
                  address: "/web/agent-browser/ui",
                }),
              );
      const previousIdentity = (await describeUi()).actor.id;
      await callUi("world.reload", { package: "@demo/ui", version: "1.1.0" });
      await until(
        async () => ({
          identity: (await describeUi()).actor.id,
          info: await callUi("world.info"),
        }),
        (value) =>
          value.identity !== previousIdentity && value.info.phase === "ready",
      );
      const after = await callUi("world.info");
      assert.deepEqual(after.world, before.world);
      assert.deepEqual(after.attachment, before.attachment);
      assert.equal(after.model.clicks, 1);
      assert.equal(after.model.text, "Unsubmitted draft ✓");
      assert.equal(
        (await callUi("ui.set", { text: "After reload" })).revision,
        "v2",
      );
      const reloaded = await snapshot(world);
      assert.equal(
        reloaded.entities.find((e) => e.metadata.symbolicId === "input").id,
        input.id,
      );
      assert.equal(await lifetime(button, sdk.GuiButton.id), buttonIncarnation);
      assert.ok(
        !reloaded.entities.some((e) => e.metadata.symbolicId === "old-badge"),
      );
      const anchor = oldDesktop.entities.find(
        (e) => e.metadata.symbolicId === `window-${before.world.id}`,
      );
      const newAnchor = (await snapshot(desktop)).entities.find(
        (e) => e.id === anchor.id,
      );
      assert.deepEqual(
        newAnchor.components.find(
          (c) => c.component === sdk.WorldAttachment.id,
        ),
        anchor.components.find((c) => c.component === sdk.WorldAttachment.id),
      );
      await action(button, sdk.GuiButton.id, { kind: "press" });
      await until(
        () => peer.call(agent, "get-state"),
        (value) => value.state.actions.length === 2,
      );
      const bad = structuredClone(ui);
      bad.manifest.version = platform === "native" ? "1.2.0" : "1.3.0";
      bad.modules["./index.ts"] += '\nconst broken:number="no";';
      await assert.rejects(publish(peer, bad));
      assert.equal(
        (await callUi("ui.set", { text: "Still usable" })).revision,
        "v2",
      );
      await callUi("world.detach");
      assert.ok(
        (await sdkHost.listWorlds()).some(
          (w) => String(w.id) === before.world.id,
        ),
      );
      await callUi("world.destroy");
      await world.close();
      report.push({
        platform,
        world: before.world,
        attachment: before.attachment,
        agent: created.ui,
        preservedState: true,
        preservedAttachment: true,
        bidirectional: true,
        removedObsoleteEntity: true,
        failedBuildPreservedActor: true,
      });
    }
    await until(
      () => page.evaluate(() => window.aos.core({ op: "pending" })),
      (count) => count === 0,
    );
    const browserState = await page.evaluate(() => ({
      errors: window.aos.errors,
      pending: window.aos.core({ op: "pending" }),
    }));
    assert.deepEqual(browserState.errors, []);
    report.push({ browser: browserState });
    await desktop.close();
    await writeFile(
      join(evidence, "report.json"),
      JSON.stringify(report, null, 2),
    );
    await rm(join(evidence, "failure.json"), { force: true });
  } catch (error) {
    await writeFile(
      join(evidence, "failure.json"),
      JSON.stringify(
        {
          error: String(error),
          stack: error.stack,
          report,
          browser: page
            ? await page.evaluate(() => window.aos?.errors).catch(() => [])
            : [],
        },
        null,
        2,
      ),
    );
    throw error;
  } finally {
    await page
      ?.evaluate(() => window.aos?.close())
      .catch((error) => console.error("browser cleanup", error));
    await browser?.close();
    await new Promise((r) => (server ? server.close(r) : r()));
    await sdkHost?.close();
    peer?.close();
    await native?.close();
    await ippRuntime?.close();
  }
});
