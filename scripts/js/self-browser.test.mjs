import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { constants } from "node:fs";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { chromium } from "@playwright/test";
import inputs from "../../crates/aos-native/src/dev_inputs.json" with {
  type: "json",
};
import { studio } from "../self-dev/browser.mjs";
import { discover } from "../self-dev/config.mjs";
import { build, identity, verify } from "../self-dev/release.mjs";

async function fixture(home) {
  const config = await discover({ browser: true });
  const workspace = join(home, "aos");
  const ippRoot = join(home, "ipp");
  async function copy(root, dest, files) {
    for (const entry of files)
      await cp(join(root, entry), join(dest, entry), {
        recursive: true,
        verbatimSymlinks: true,
        mode: constants.COPYFILE_FICLONE,
      });
  }
  await copy(config.workspace, workspace, [
    ...inputs.aos,
    ...inputs.browser,
    inputs.bindgen,
    inputs.v8,
    "docs",
  ]);
  await copy(config.ippRoot, ippRoot, [
    ...inputs.ipp,
    inputs.font,
    inputs.mono,
    "docs",
  ]);
  return build(home, null, { config: { ...config, workspace, ippRoot } });
}

// Observe the same lifecycle events as the browser. The process starting is
// insufficient evidence of activation. Require a real world frame in Chromium.
function outcome(dev, expected = "ready") {
  let started = false;
  const result = Promise.withResolvers();
  const off = dev.subscribe((state) => {
    if (["building", "starting"].includes(state.phase)) started = true;
    if (!started || !["ready", "failed"].includes(state.phase)) return;
    if (state.phase === expected) result.resolve(state);
    else
      result.reject(Error([state.step, state.error, ...state.log].join("\n")));
  });
  return result.promise.finally(off);
}

async function edit(page, project, path, name, before, after) {
  await page.click("#show-workspace");
  await page.click("#project-" + project);
  await page.click("#source-files");
  await page.fill("#search", path);
  await page.click(`#files [data-path="${path}"]`);
  await page.click(`#outline [data-name="${name}"]`);
  await page.click("#edit-symbol");
  const field = page.locator("#draft");
  await field.waitFor({ state: "visible" });
  const source = await field.inputValue();
  assert.ok(source.includes(before), source);
  await field.fill(source.replace(before, after));
  await page.click("#preview-change");
  await page.click("#apply-change");
  await page.locator("#editor").waitFor({ state: "hidden" });
}

async function invalidRelease(home, dir) {
  const copy = join(home, "broken");
  await cp(dir, copy, { recursive: true, mode: constants.COPYFILE_FICLONE });
  // Verify a self-consistent release digest cannot hide a stale SDK.
  const path = join(copy, "authoring.json");
  const sourceCatalog = await readFile(path, "utf8");
  const catalog = JSON.parse(sourceCatalog);
  const pkg = Object.values(catalog.packages).find(
    (item) => item.manifest.name === "@ipp/sdk",
  );
  pkg.modules["./index.ts"] += "\n// stale bindings";
  await writeFile(path, JSON.stringify(catalog));
  const stale = await identity(copy);
  const stored = join(home, "releases", stale);
  await rename(copy, stored);
  await assert.rejects(verify(home, stale), /SDK content/);
  await rename(stored, copy);
  await writeFile(path, sourceCatalog);
  const app = join(copy, "browser/app.mjs");
  const source = await readFile(app, "utf8");
  await writeFile(
    app,
    source.replace(
      'case "started":',
      'case "started": throw Error("Rejected test renderer");',
    ),
  );
  const id = await identity(copy);
  await rename(copy, join(home, "releases", id));
  return id;
}

test("Browser edits both projects, rotates the IPP SDK and world, and retains the last working release", {
  timeout: 3600000,
}, async (t) => {
  await mkdir("work", { recursive: true });
  const home = await mkdtemp(resolve("work/self-web-test-"));
  let instance, browser;
  t.after(async () => {
    await browser?.close();
    await instance?.close();
    await rm(home, { recursive: true, force: true });
  });
  const first = await fixture(home);
  const old = await verify(home, first);
  const broken = await invalidRelease(home, old.dir);
  const port = randomInt(12500, 30000);
  instance = await studio({ home, port });
  const { dev, url } = instance;
  const { origin, hash } = new URL(url);
  assert.equal((await fetch(origin + "/events")).status, 401);
  const token = new URLSearchParams(hash.slice(1)).get("code");
  const request = (op, params = {}, from = origin, credential = token) =>
    fetch(origin + "/call", {
      method: "POST",
      headers: {
        Origin: from,
        Authorization: "Bearer " + credential,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ op, params }),
    });
  assert.equal(
    (await request("list", {}, "http://127.0.0.1:8000")).status,
    403,
  );
  assert.equal((await request("write", { path: "Cargo.lock" })).status, 400);
  assert.equal(
    (
      await request("read", {
        project: "aos",
        path: "../ipp/docs/architecture.md",
      })
    ).status,
    400,
  );
  assert.equal((await request("present", { ticket: "unrelated" })).status, 400);

  async function scoped(role, target) {
    const response = await request("access.issue", {
      label: role,
      grants: [{ role, target, revision: 1 }],
    });
    assert.equal(response.status, 200);
    const {
      value: { id, url },
    } = await response.json();
    const credential = new URLSearchParams(new URL(url).hash.slice(1)).get(
      "code",
    );
    return {
      id,
      command: (op, params) => request(op, params, origin, credential),
    };
  }
  const reader = await scoped("read", "aos");
  const release = await scoped("deploy", first);
  const recoveryLink = await scoped("recover", "installation");
  assert.equal((await release.command("activate", { id: broken })).status, 403);
  assert.equal((await release.command("restart")).status, 403);
  assert.equal(
    (await recoveryLink.command("activate", { id: first })).status,
    403,
  );
  // No operator browser is connected. Revoke a real deployment while
  // its new process is waiting for its first presentation receipt.
  const interrupted = outcome(dev, "failed");
  const pending = Promise.withResolvers();
  const off = dev.subscribe((state) => {
    if (state.pending) pending.resolve(state.pending);
    else if (state.phase === "failed") pending.reject(Error(state.error));
  });
  assert.equal((await release.command("activate", { id: first })).status, 200);
  const frame = await pending.promise;
  off();
  assert.equal(
    (await reader.command("present", { ticket: frame.ticket })).status,
    403,
  );
  assert.equal((await reader.command("cancel")).status, 403);
  assert.equal(
    (await request("access.revoke", { id: release.id })).status,
    200,
  );
  assert.equal((await interrupted).active, null);
  assert.equal(dev.pid, undefined);
  assert.equal((await release.command("activate", { id: first })).status, 401);

  browser = await chromium.launch({ args: ["--enable-unsafe-swiftshader"] });
  const page = await browser.newPage({
    viewport: { width: 1440, height: 940 },
  });
  await page.addInitScript(() =>
    document.addEventListener(
      "presented",
      (event) => {
        window.drawnApps = event.detail.scene.subgrids.map(
          (area) => area.owner,
        );
      },
      true,
    ),
  );
  const failures = [];
  page.on("pageerror", (error) => failures.push(error.message));
  page.setDefaultTimeout(90000);
  await page.goto(url);
  assert.match(await page.locator("#content h1").textContent(), /AOS/);
  assert.equal(page.url(), origin + "/");
  await page.click("#project-ipp");
  await page.locator("#content h1").filter({ hasText: "IPP" }).waitFor();

  async function switchTo(button, expected) {
    await page.click("#show-releases");
    await page.click(button);
    const result = outcome(dev, expected);
    await page.click("#confirm-yes");
    return result;
  }
  const activate = (id, expected) =>
    switchTo(`[data-activate="${id}"]`, expected);
  const initial = await activate(first);
  assert.ok(initial.frame.drawCalls > 0);
  assert.equal(initial.pin, old.browser.pin);
  const original = dev.pid;
  await page.click("#show-preview");
  const canvas = page
    .frameLocator("#preview iframe")
    .locator("canvas[aria-label='AOS IPP surface']");
  await canvas.focus();
  await page.keyboard.press("v");
  await page.waitForFunction(
    () =>
      JSON.parse(sessionStorage.getItem("aos.studio.layout"))?.apps.length ===
      0,
  );
  await page.keyboard.press("v");
  await page.waitForFunction(() =>
    JSON.parse(sessionStorage.getItem("aos.studio.layout"))?.apps.some(
      (app) => app.name === "assistant",
    ),
  );
  const rejected = await activate(broken, "failed");
  assert.match(rejected.error, /Rejected test renderer/);
  assert.equal(dev.pid, original);
  assert.equal(rejected.active, first);

  await edit(
    page,
    "aos",
    "crates/aos-native/src/main.rs",
    "argument",
    "missing {flag}",
    "missing argument {flag}",
  );
  // Change compiled IPP code independently of the generated client. The
  // black box preserves the matrix values while changing the WASM product.
  await edit(
    page,
    "ipp",
    "crates/ipp-core/src/math.rs",
    "multiply",
    "std::array::from_fn",
    "let a = std::hint::black_box(a);\n    std::array::from_fn",
  );
  await edit(
    page,
    "ipp",
    "packages/ipp-client/src/profiling.ts",
    "hostProfiling",
    "an IPP Host client",
    "an active IPP Host client",
  );
  const completed = outcome(dev);
  await page.click("#build");
  const { candidate, running } = await completed;
  assert.equal(running, first);
  assert.equal(dev.pid, original);
  const next = await verify(home, candidate);
  assert.notEqual(old.browser.pin, next.browser.pin);
  assert.notEqual(old.browser.world, next.browser.world);
  assert.notEqual(old.pin, next.pin);
  const runtime = async ({ dir }) =>
    JSON.parse(await readFile(join(dir, "browser/ipp/build-identity.json")))
      .runtime;
  assert.notEqual(await runtime(old), await runtime(next));
  assert.match(
    await readFile(join(next.dir, "browser/ipp/profiling.js"), "utf8"),
    /an active IPP Host client/,
  );
  assert.throws(
    () =>
      execFileSync(join(next.dir, "aos-native"), ["app-serve"], {
        stdio: "pipe",
      }),
    /missing argument --bundle/,
  );
  const selected = await scoped("deploy", candidate);
  assert.equal((await selected.command("activate", { id: first })).status, 403);
  const switched = outcome(dev);
  assert.equal(
    (await selected.command("activate", { id: candidate })).status,
    200,
  );
  const updated = await switched;
  assert.equal(updated.previous, first);
  assert.equal(updated.pin, next.browser.pin);
  assert.notEqual(dev.pid, original);
  assert.ok(updated.frame.drawCalls > 0);
  await page.click("#show-preview");
  await canvas.waitFor();
  const surface = page
    .frames()
    .find(
      (frame) =>
        new URL(frame.url()).searchParams.get("preview") ===
        updated.live.ticket,
    );
  assert.ok(surface);
  assert.ok(
    (await surface.evaluate(() => window.drawnApps)).includes(
      "/apps/assistant",
    ),
  );
  assert.ok(
    await page.evaluate(() =>
      JSON.parse(sessionStorage.getItem("aos.studio.layout")).apps.some(
        (app) => app.name === "assistant",
      ),
    ),
  );
  const restarting = outcome(dev);
  assert.equal((await recoveryLink.command("restart")).status, 200);
  const restarted = await restarting;
  assert.equal(restarted.active, candidate);
  assert.notEqual(restarted.live.ticket, updated.live.ticket);
  const restored = await switchTo("#rollback");
  assert.equal(restored.pin, old.browser.pin);
  assert.equal(restored.active, first);
  assert.equal(restored.previous, candidate);
  const recovery = outcome(dev);
  process.kill(dev.pid, "SIGKILL");
  const recovered = await recovery;
  assert.equal(recovered.active, candidate);
  assert.equal(recovered.previous, null);
  await instance.close();
  instance = await studio({ home, port });
  // A fresh limited subscriber to an installed launcher cannot start it.
  const fresh = new URLSearchParams(new URL(instance.url).hash.slice(1)).get(
    "code",
  );
  const {
    value: { url: watch },
  } = await (
    await request(
      "access.issue",
      {
        label: "reader",
        grants: [{ role: "read", target: "ipp", revision: 1 }],
      },
      origin,
      fresh,
    )
  ).json();
  const observer = await browser.newPage();
  await observer.goto(watch);
  await observer.locator("#content h1").filter({ hasText: "IPP" }).waitFor();
  assert.equal(instance.dev.status().phase, "idle");
  assert.equal(instance.dev.pid, undefined);
  await observer.close();
  const resumed = outcome(instance.dev);
  await page.goto(instance.url);
  assert.equal((await resumed).running, candidate);
  assert.deepEqual(failures, []);
});
