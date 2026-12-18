import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "@playwright/test";
import { browserServer } from "./browser-server.mjs";
import { connect, host } from "./semantic-transport.mjs";

test("browser Rust host mounts native host, owns actors and routes both ways with aliases", {
  timeout: 120000,
}, async () => {
  const state = await mkdtemp(join(tmpdir(), "aos-browser-host-"));
  let native, peer, browser, server, page;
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
    const pkg = {
      manifest: {
        manifestVersion: 1,
        name: "@test/browser-host",
        version: "1.0.0",
        description: "Host integration actor",
        exports: { ".": "./index.ts" },
        dependencies: { "@aos": "^1.7.0" },
      },
      modules: {
        "./index.ts": `
      import {defineActor,message} from "@aos";
      export default defineActor({
        description: {actorType: "probe", description: "Probe actor", messages: {
          echo: message(["incoming"], "Echo", {type:"object", properties:{text:{type:"string"}}, required:["text"], additionalProperties:false}),
          relay: message(["incoming"], "Ask another actor"),
          changed: message(["incoming"], "Update and query the other registry"),
          track: message(["incoming"], "Send to another actor and return the message ID"),
          record: message(["incoming", "outgoing"], "Record the received message ID"),
          result: message(["outgoing"], "Reply"),
        }},
        initialState: {count: 0, recorded: ""},
        async receive(m, ctx) {
          await ctx.update(s => {s.count++;});
          const p = m.message.payload;
          if (m.message.type === "record") {
            await ctx.update(s => {s.recorded = m.id;});
            return;
          }
          const value = m.message.type === "track" ? {id: await ctx.sendTracked(p.address as string, "record")} :
            m.message.type === "relay" ? await ctx.call(p.address as string, "echo", {text:p.text}) :
            m.message.type === "changed" ? await ctx.describe(p.address as string) : {text:p.text};
          await ctx.reply(m, "result", value);
        }
      });
    `,
      },
    };
    await peer.call("/js/_packages", "packages.publish", { package: pkg });
    await peer.call("/js/_packages", "packages.spawn", {
      name: pkg.manifest.name,
      version: "1.0.0",
      address: "/js/probe",
    });
    server = await browserServer();
    browser = await chromium.launch();
    page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const result = await page.evaluate(
      async ({ endpoint, bridge }) => {
        const { BrowserHost } = await import("/runtime/browser/host.mjs");
        const h = await BrowserHost.create({
          wasmModule: "/work/browser/aos_browser.js",
          namespace: "/js",
          bridge,
          trustedActors: true,
          trustedPeers: true,
          packageHost: "/js-2",
          storage: `test-${Date.now()}`,
        });
        window.aos = h;
        const alias = await h.connect(endpoint, "/js");
        const build = await h.getBuild("@test/browser-host", "1.0.0");
        await h.spawn("/js/probe", build);
        const remote = await h.call(`${alias}/probe`, "echo", {
          text: "from browser",
        });
        const relay = await h.call(`${alias}/probe`, "relay", {
          address: "/js-2/probe",
          text: "back to browser",
        });
        // JWT transport metadata must not consume the actor's 64 KiB allowance.
        const large = await h.call(`${alias}/probe`, "relay", {
          address: "/js-2/probe",
          text: "x".repeat(64000),
        });
        const discovery = await h.call(`${alias}/probe`, "changed", {
          address: "/js-2/probe",
        });
        const tracked = await h.call("/js/probe", "track", {
          address: `${alias}/probe`,
        });
        // Dispatch returns before the remote actor finishes updating its state.
        let receiver = await h.call(`${alias}/probe`, "get-state");
        const deadline = performance.now() + 5000;
        while (!receiver.state.recorded && performance.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          receiver = await h.call(`${alias}/probe`, "get-state");
        }
        const local = await h.call("/js/_registry", "registry.list");
        const distant = await h.call(`${alias}/_registry`, "registry.list");
        let malformed = false;
        try {
          await h.call("/js/probe", "echo", { text: 12 });
        } catch {
          malformed = true;
        }
        let wildcard = false;
        try {
          await h.call("/**/probe", "echo", { text: "bad" });
        } catch {
          wildcard = true;
        }
        // Some recipients reject echo. Their unhandled replies must not
        // prevent the matching probe from receiving its copy.
        const before = await h.call("/js/probe", "get-state");
        await h.route(
          h.envelope(h.driver, "/js/*", "echo", { text: "fanout" }),
        );
        await new Promise((r) => setTimeout(r, 100));
        const current = await h.call("/js/probe", "get-state");
        const localId = h.entries.get("/js/probe").actor.id;
        await h.restart(h.entries.get("/js/probe"), build);
        const restored = await h.call("/js/probe", "get-state");
        return {
          alias,
          remote,
          relay,
          largeBytes: large.text.length,
          discovery,
          sentId: tracked.id,
          receivedId: receiver.state.recorded,
          local,
          distant,
          malformed,
          wildcard,
          before,
          current,
          restored,
          localId,
          nextId: h.entries.get("/js/probe").actor.id,
          pending: h.core({ op: "pending" }),
          errors: h.errors,
        };
      },
      {
        endpoint: native.endpoint,
        bridge: await readFile("runtime/js/actor.js", "utf8"),
      },
    );
    assert.equal(result.alias, "/js-2");
    assert.equal(result.remote.text, "from browser");
    assert.equal(result.relay.text, "back to browser");
    assert.equal(result.largeBytes, 64000);
    assert.ok(result.sentId);
    assert.equal(result.sentId, result.receivedId);
    // The relay wraps this in an application payload: addresses inside that
    // payload retain the native actor's view. Direct registry results translate.
    assert.equal(result.discovery.actor.address, "/js-2/probe");
    assert.ok(result.local.actors.some((a) => a.address === "/js/probe"));
    assert.ok(result.distant.actors.some((a) => a.address === "/js-2/probe"));
    assert.ok(result.malformed);
    assert.ok(result.wildcard);
    assert.equal(result.current.state.count, result.before.state.count + 1);
    assert.equal(result.restored.state.count, result.current.state.count);
    assert.notEqual(result.localId, result.nextId);
    assert.deepEqual(result.errors, []);
  } finally {
    await page?.evaluate(() => window.aos?.close());
    await browser?.close();
    await new Promise((r) => (server ? server.close(r) : r()));
    peer?.close();
    await native?.close();
  }
});
