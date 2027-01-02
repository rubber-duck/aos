import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compileUI, ipp } from "../../apps/ipp/compile.mjs";
import { clipSeconds } from "../../apps/ipp/grid/arrival.ts";
import { palette } from "../../apps/ipp/web/cyber-glass.mjs";
import { createApp } from "../../work/ipp-app/native/native.mjs";
import { accessShield, operatorChange, verifyAccess } from "./ipp-access.mjs";
import {
  exposeAccessWorld,
  verifyAccessWorld,
  verifyReview,
} from "./ipp-access-world.mjs";
import { colors } from "../../apps/ipp/web/logo.mjs";
import { boxProjection } from "../../apps/ipp/web/projection.mjs";
import { withRendererSdk } from "../../apps/ipp/web/renderer-sdk.mjs";
import { cable } from "./fixtures/cable.mjs";
import { startAppServer } from "./ipp-app-server.mjs";
import { launchBrowser } from "./launch-browser.mjs";
import { picture } from "./picture.mjs";

function center(scene, action) {
  const box = scene.controls.find((control) => control.action === action);
  assert.ok(box, action);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}
// Only IPP edits the field. Click its projected canvas bounds and observe
// the hidden platform mirror after the runtime acknowledges each change.
function shellEditor(desk) {
  const { page } = desk;
  const target = () => desk.current.scene.controls.find((c) => c.editor);
  const buffer = page.locator("textarea[data-ipp-native-text]");
  async function focus() {
    if (
      !(await page.evaluate(
        () => document.activeElement?.dataset.ippNativeText,
      ))
    ) {
      const c = target();
      assert.ok(c);
      await page.mouse.click(c.x + c.width / 2, c.y + c.height / 2);
    }
    await page.waitForFunction(
      () => document.activeElement?.dataset.ippNativeText,
    );
  }
  async function wait(text) {
    await page.waitForFunction(
      (text) => document.activeElement?.value === text,
      text,
    );
  }
  return {
    async fill(text) {
      await focus();
      if (await buffer.inputValue()) {
        await page.keyboard.press("Control+a");
        await page.waitForFunction(() => {
          const field = document.activeElement;
          return (
            field.selectionStart === 0 &&
            field.selectionEnd === field.value.length
          );
        });
      }
      await page.keyboard.insertText(text);
      await wait(text);
    },
    wait,
    async inputValue() {
      await focus();
      return buffer.inputValue();
    },
    press: (key) => page.keyboard.press(key),
    isVisible: () => !!target(),
    bounds: target,
  };
}

const shellActor = "/world/shell",
  readingActor = "/apps/reading";
// `reading` is the eye, on servers with an agent that could read the screen.
function emptyShell(frame, { reading = false } = {}) {
  const { scene } = frame;
  assert.equal(scene.overlay.active, null);
  assert.deepEqual(scene.overlay.parts.map((p) => p.finish).filter(Boolean), [
    "key",
    "logo",
    "expandIcon",
    "lightIcon",
    ...(reading ? ["eyeIcon"] : []),
  ]);
  assert.deepEqual(
    scene.controls.map((c) => [c.owner, c.action, c.anchor]),
    [
      [shellActor, "menu:agents", "shell"],
      [shellActor, "menu:light", "top-right"],
      ...(reading ? [[readingActor, "reading:access", "top-right"]] : []),
    ],
  );
  assert.ok(scene.controls.every((c) => c.overlay));
  assert.deepEqual(scene.areas, []);
  // Nothing waits, so nothing in the corner says so.
  assert.ok(!scene.overlay.parts.some((p) => /waiting/.test(p.label)));
  assert.deepEqual(new Set(frame.outputs), new Set(["camera", "canvas"]));
}
function painted(frame) {
  assert.ok(frame.drawCalls > 0);
  assert.ok(BigInt(frame.tick) > 0n);
  assert.ok(frame.actorMs >= 0 && frame.presentationMs >= 0);
}

test("the packaged server can compile a registry publication without the source tree", () => {
  const source = {
    manifest: {
      manifestVersion: 1,
      version: "1.0.0",
      name: "@example",
      description: "Bundled compiler probe",
      exports: { ".": "./index.ts" },
      dependencies: {},
    },
    modules: { "./index.ts": "export const ids: Set<string> = new Set();" },
  };
  const build = JSON.parse(
    execFileSync("./aos-native", ["app-build", "--platform", "native"], {
      cwd: "work/ipp-app/native",
      input: JSON.stringify([source]),
    }),
  );
  assert.equal(build.package, source.manifest.name);
  assert.match(build.files[build.entry.replace(/\.ts$/, ".js")], /new Set/);
});

async function nativeApp(t) {
  const state = await mkdtemp(join(tmpdir(), "aos-native-"));
  const app = await createApp({ state });
  t.after(async () => {
    await app.close();
    await rm(state, { recursive: true, force: true });
  });
  return app;
}

test("two native IPP outputs under one host retain independent states", {
  timeout: 60000,
}, async (t) => {
  const app = await nativeApp(t);
  const first = await app.open({ display: false });
  const initial = await first.resize({ width: 960, height: 680 });
  painted(initial);
  assert.equal(initial.pixels.byteLength, 960 * 680 * 4);
  const bytes = new Uint8Array(initial.pixels);
  assert.notDeepEqual(
    bytes.slice(0, 4),
    bytes.slice((250 * 960 + 220) * 4, (250 * 960 + 220) * 4 + 4),
  );
  const saved = await first.press(center(initial.scene, colors.amber));
  painted(saved);
  assert.ok(BigInt(saved.sequence) > BigInt(initial.sequence));
  assert.equal(saved.scene.model.selected, 1);
  assert.notDeepEqual(saved.pixels, initial.pixels);
  const second = await app.open({ display: false });
  const other = await second.resize({ width: 390, height: 800 });
  painted(other);
  assert.equal(other.scene.model.selected, 0);
  await second.close();
  const resized = await first.resize({ width: 390, height: 800 });
  assert.equal(resized.scene.model.selected, 1);
  const restored = await first.press(center(resized.scene, colors.cyan));
  assert.deepEqual(restored.scene.model, initial.scene.model);
  t.diagnostic(
    `Native selection took ${saved.actorMs.toFixed(1)} ms for AOS and ${saved.presentationMs.toFixed(1)} ms for IPP capture`,
  );
});

test("X11 window accepts a completed IPP frame", {
  skip: !process.env.DISPLAY,
  timeout: 30000,
}, async (t) => {
  const app = await nativeApp(t);
  const presented = Promise.withResolvers();
  await app.open({ onFrame: (_, frame) => presented.resolve(frame) });
  painted(await presented.promise);
});

// The loading screen draws on a canvas of its own.
const shellCanvas = "canvas:not(#loading)";
async function room(t, route = "", options) {
  const server = options?.server ?? (await startAppServer(undefined, options));
  if (!options?.server) t.after(() => server.close());
  const { url, code } = server;
  const origin = new URL(url).origin;
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 960, height: 680 },
    reducedMotion: "no-preference",
    hasTouch: options?.hasTouch,
  });
  if (options?.init) await context.addInitScript(options.init);
  // Another screen of somebody who is signed in already.
  if (options?.as)
    await context.addCookies(await options.as.page.context().cookies());
  const page = await context.newPage();
  const failures = [];
  page.on("pageerror", (error) => failures.push(String(error)));
  await page.addInitScript(() =>
    document.addEventListener(
      "presented",
      (e) => {
        window.frame = e.detail;
        window.framesByAction ??= {};
        window.framesByAction[e.detail.action] = e.detail;
      },
      true,
    ),
  );
  // Expose the test tab's real controller only inside its worker. No
  // production debug route or actor permission is needed by this fixture.
  await page.route("**/runtime/browser/host.mjs", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body:
        (await response.text()) +
        `
        const create = BrowserHost.create;
        BrowserHost.create = async (...args) => {
          globalThis.testHost = await create(...args);
          return globalThis.testHost;
        };`,
    });
  });
  await options?.prepare?.(page);
  await page.goto(url + route);
  const worker = () =>
    page.workers().find((w) => w.url().endsWith("/aos-worker.mjs"));
  const call = (to, type, payload = {}) =>
    worker().evaluate(
      ([to, type, payload]) => globalThis.testHost.call(to, type, payload),
      [to, type, payload],
    );
  let current;
  async function login() {
    await page.fill("input", code);
    const link = page.waitForEvent("websocket");
    await page.click("button[type=submit]");
    const socket = await link;
    assert.ok(
      socket
        .url()
        .startsWith(
          `${origin.replace("http:", "ws:")}/aos?controller=browser-`,
        ),
    );
    await refresh();
    return socket;
  }
  // The Shell arrives empty. Wait until every application is open, its floor
  // is built and its panels have faded in.
  async function frame(after = "0", action) {
    await page.waitForFunction(
      ([value, action]) => {
        const f = action ? window.framesByAction?.[action] : window.frame;
        return (
          (BigInt(f?.sequence ?? 0) > BigInt(value) &&
            !document.querySelector("#loading") &&
            !window.frame.scene.opening &&
            (f.scene.areas ?? []).every(
              (area) =>
                Date.now() > area.builtAt + 600 ||
                matchMedia("(prefers-reduced-motion: reduce)").matches,
            )) ||
          document.querySelector("#status a:not([hidden])")
        );
      },
      [after, action],
      // Startup alone takes 20 s when several browsers draw without a GPU.
      { timeout: 60000 },
    );
    const result = await page.evaluate(
      (action) => (action ? window.framesByAction?.[action] : window.frame),
      action,
    );
    assert.ok(
      result && BigInt(result.sequence) > BigInt(after),
      await page.locator("body").textContent(),
    );
    painted(result);
    assert.ok(!("chat" in result.scene));
    if (result.scene.areas?.some((a) => a.owner === "/apps/chat"))
      result.selected = (await call("/apps/chat", "get-state")).state.selected;
    return result;
  }
  async function refresh() {
    current = await frame();
  }
  async function next(action) {
    current = await frame(current.sequence, action);
  }
  const press = async (action) => {
    const { x, y } = center(current.scene, action);
    await page.mouse.click(x, y);
    await next("screen.press");
    return current.scene.model;
  };
  async function key(k) {
    await page.keyboard.press(k);
    await next(
      k === "c" || k === "s"
        ? "screen.toggle"
        : k === "Escape"
          ? "screen.dismiss"
          : k.startsWith("Arrow")
            ? "screen.navigate"
            : "screen.view",
    );
  }
  return {
    page,
    server,
    failures,
    login,
    refresh,
    next,
    press,
    key,
    call,
    worker,
    get current() {
      return current;
    },
  };
}

test("the mark shows what startup has finished until the Shell is on screen", {
  timeout: 60000,
}, async (t) => {
  // Without Chat nothing enters the World, so its ground stays as it is.
  const server = await startAppServer();
  t.after(() => server.close());
  // The sign-in page may show the logo. Nothing else is public.
  for (const [path, status, type] of [
    ["logo.svg", 200, "image/svg+xml"],
    ["logo-name.svg", 200, "image/svg+xml"],
    ["logo.mjs", 401],
    ["loading.mjs", 401],
  ]) {
    const response = await fetch(new URL(path, server.url));
    assert.equal(response.status, status, path);
    if (type) assert.equal(response.headers.get("content-type"), type);
  }
  const browser = await launchBrowser();
  t.after(() => browser.close());
  // How strongly each part is lit, from the pixels just inside its outline.
  const lit = (page) =>
    page.evaluate(async () => {
      const { logoScene } = await import("/logo.mjs");
      const mark = document.querySelector("#loading");
      const { clientWidth: width, clientHeight: height } = mark;
      const { faces } = logoScene(
        { width, height },
        { levels: [0, 0, 0, 0], flashes: [0, 0, 0, 0] },
      );
      const context = mark.getContext("2d");
      const strength = (tint) => {
        let sum = 0;
        for (const { points } of faces.filter((f) => f.tint === tint))
          for (const [x, y] of points) {
            const { data } = context.getImageData(x - 3, y - 3, 7, 7);
            // The tiles behind the mark cover their pixels too, but darkly.
            for (let i = 0, best = 0; i < data.length; i += 4) {
              const bright = Math.max(data[i], data[i + 1], data[i + 2]);
              const light = (bright * data[i + 3]) / 255;
              if (light > best) {
                sum += light - best;
                best = light;
              }
            }
          }
        return sum;
      };
      return { cyan: strength("cyan"), amber: strength("amber") };
    });
  for (const reducedMotion of ["reduce", "no-preference"]) {
    const context = await browser.newContext({
      viewport: { width: 960, height: 680 },
      reducedMotion,
    });
    const page = await context.newPage();
    const failures = [];
    page.on("pageerror", (error) => failures.push(String(error)));
    // Hold the renderer back, so that startup stops after its first step.
    const held = Promise.withResolvers();
    await page.route("**/ipp/runtime.wasm", async (route) => {
      await held.promise;
      await route.continue();
    });
    await page.goto(server.url);
    await page.fill("input", server.code);
    await page.click("button[type=submit]");
    await page.getByText("Opening AOS…").waitFor();
    if (reducedMotion === "reduce") {
      const picture = () =>
        page.evaluate(() => document.querySelector("#loading").toDataURL());
      const before = await picture();
      const { cyan, amber } = await lit(page);
      assert.ok(cyan > amber * 2, `${cyan} against ${amber}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(await picture(), before, "a still mark");
    }
    assert.equal(await page.locator("#status a:visible").count(), 0);
    // Keep how the screen ended and the last thing its canvas showed.
    await page.evaluate(() => {
      const status = document.querySelector("#status");
      const mark = document.querySelector("#loading");
      new MutationObserver((_, observer) => {
        if (mark.isConnected) return;
        observer.disconnect();
        window.ended = { how: status.dataset.done, mark: mark.toDataURL() };
      }).observe(status, { childList: true });
    });
    held.resolve();
    await page.waitForSelector("#status", { state: "hidden" });
    const ended = await page.evaluate(() => window.ended);
    assert.equal(
      ended.how,
      reducedMotion === "reduce" ? undefined : "flight",
      "only a moving mark flies",
    );
    if (ended.how) {
      // The mark ends exactly where the Shell shows it on its first button.
      const shell = await page.screenshot();
      const [landed, drawer] = await page.evaluate(
        (sources) =>
          Promise.all(
            sources.map(async (source) => {
              const image = new Image();
              image.src = source;
              await image.decode();
              const canvas = new OffscreenCanvas(60, 60);
              const context = canvas.getContext("2d");
              context.drawImage(image, 0, 0);
              const { data } = context.getImageData(0, 0, 60, 60);
              const box = { left: 60, top: 60, right: 0, bottom: 0 };
              for (let i = 0; i < data.length; i += 4) {
                if (data[i + 1] < 140 || data[i + 3] < 140) continue;
                const [x, y] = [(i / 4) % 60, Math.floor(i / 4 / 60)];
                box.left = Math.min(box.left, x);
                box.top = Math.min(box.top, y);
                box.right = Math.max(box.right, x);
                box.bottom = Math.max(box.bottom, y);
              }
              return box;
            }),
          ),
        [ended.mark, `data:image/png;base64,${shell.toString("base64")}`],
      );
      assert.ok(drawer.right - drawer.left > 20, JSON.stringify(drawer));
      for (const side of ["left", "top", "right", "bottom"])
        assert.ok(
          Math.abs(landed[side] - drawer[side]) <= 1,
          `${side}: ${JSON.stringify({ landed, drawer })}`,
        );
      // The World keeps the ground of the loading screen: its tiles have
      // their rims and gaps where the loading screen draws them. They rise and
      // sink all the time, so look for the moment of the picture.
      const { rims, gaps } = await page.evaluate(
        async (source) => {
          const { groundScene } = await import("/logo.mjs");
          const image = new Image();
          image.src = source;
          await image.decode();
          const { width, height } = image;
          const context = new OffscreenCanvas(width, height).getContext("2d");
          context.drawImage(image, 0, 0);
          const { data } = context.getImageData(0, 0, width, height);
          const { idleSeconds } = await import("/ground.mjs");
          const mean = (tiles, reach) => {
            let [sum, count] = [0, 0];
            for (const { points } of tiles) {
              const middle = [0, 1].map(
                (i) => points.reduce((n, p) => n + p[i], 0) / 4,
              );
              points.forEach((a, n) => {
                const b = points[(n + 1) % 4];
                const [x, y] = middle.map((m, i) =>
                  Math.floor(m + ((a[i] + b[i]) / 2 - m) * reach),
                );
                if (x < 0 || y < 60 || x >= width || y >= height) return;
                sum += data[(y * width + x) * 4 + 1];
                count++;
              });
            }
            return sum / count;
          };
          let best = { rims: 0, gaps: 1 };
          for (let seconds = 0; seconds < 12; seconds += 0.25) {
            const tiles = groundScene(
              { width, height },
              seconds / idleSeconds,
              () => 0,
            );
            const now = { rims: mean(tiles, 1), gaps: mean(tiles, 1.087) };
            if (now.rims / now.gaps > best.rims / best.gaps) best = now;
          }
          return best;
        },
        `data:image/png;base64,${shell.toString("base64")}`,
      );
      assert.ok(rims > gaps * 1.15, `rims ${rims}, gaps ${gaps}`);
    }
    assert.equal(await page.locator("#loading").count(), 0);
    assert.equal(await page.locator(shellCanvas).count(), 1);
    assert.ok(await page.locator(shellCanvas).getAttribute("data-sequence"));
    assert.deepEqual(failures, []);
    await context.close();
  }
});

test("IPP can measure a clip from its end, however long it waits for a floor", () => {
  let refused = 0;
  for (let i = 0; i < 1000; i++) {
    const needed = (i * 1.7) / 1000 + 0.35;
    if (Math.fround(needed) > needed) refused++;
    const seconds = clipSeconds(needed);
    assert.equal(Math.fround(seconds), seconds);
    assert.ok(seconds >= needed && seconds < needed + 0.001);
  }
  // Without it, many clips would be refused.
  assert.ok(refused > 100);
});

test("applications enter an empty grid once the mark has landed", {
  timeout: 90000,
}, async (t) => {
  const server = await startAppServer(undefined, { chatFixture: true });
  t.after(() => server.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 640, height: 480 },
  });
  const failures = [];
  async function visit(media = {}) {
    const page = await context.newPage();
    await page.emulateMedia(media);
    page.on("pageerror", (error) => failures.push(String(error)));
    await page.addInitScript(() => {
      window.steps = [];
      document.addEventListener(
        "presented",
        ({ detail }) => {
          const { opening, areas } = detail.scene;
          window.steps.push({
            action: detail.action,
            opening,
            mark: !!document.querySelector("#loading"),
            at: Date.now(),
            areas: areas.map(({ owner, builtAt }) => ({ owner, builtAt })),
          });
        },
        true,
      );
    });
    await page.goto(server.url);
    return page;
  }
  const done = (page) =>
    page.waitForFunction(() =>
      window.steps.some(({ opening }) => opening === false),
    );
  const first = await visit();
  await first.fill("input", server.code);
  await first.click("button[type=submit]");
  await done(first);
  const steps = await first.evaluate(() => window.steps);
  assert.deepEqual(steps[0].areas, [], "the Shell arrives empty");
  assert.equal(steps[0].opening, true);
  assert.equal(steps[0].mark, true);
  const entered = steps.find(({ areas }) => areas.length);
  assert.equal(entered.action, "screen.open");
  assert.equal(entered.mark, false, "the mark has landed");
  assert.equal(entered.areas[0].owner, "/apps/chat");
  await first.close();

  // Leaving before the applications are back must not empty the layout.
  const early = await visit();
  await early.waitForFunction(() => window.steps.length > 0);
  assert.equal(await early.evaluate(() => window.steps.at(-1).opening), true);
  await early.close();
  const again = await visit();
  await done(again);
  assert.deepEqual(
    await again.evaluate(() => window.steps.at(-1).areas.map((a) => a.owner)),
    ["/apps/chat"],
  );
  await again.close();

  // Without motion there is no flight to wait for.
  const still = await visit({ reducedMotion: "reduce" });
  await done(still);
  const [only] = await still.evaluate(() => window.steps);
  assert.equal(only.opening, false);
  assert.deepEqual(
    only.areas.map((a) => a.owner),
    ["/apps/chat"],
  );
  assert.deepEqual(failures, []);
});

test("access links sign in once, clean the fragment and keep the requested world", {
  timeout: 60000,
}, async (t) => {
  const desk = await room(t, "?fx=off#world&code=invalid");
  const { page, server } = desk;
  await page.waitForSelector("#error:not(:empty)");
  const clean = server.url + "?fx=off#world";
  assert.equal(page.url(), clean);
  assert.equal((await page.context().cookies()).length, 0);
  assert.equal(await page.inputValue("#code"), "");
  await page.goto(clean + "&code=" + encodeURIComponent(server.code));
  await desk.refresh();
  emptyShell(desk.current);
  assert.equal(page.url(), clean);
  const session = async () =>
    (await page.context().cookies()).find((c) => c.name === "aos_session");
  const cookie = await session();
  assert.ok(cookie.httpOnly && cookie.sameSite === "Strict");
  // A new document with a valid cookie must also remove the code, without
  // creating a second session or forwarding it as a launch instruction.
  await page.goto(server.url + "#code=" + encodeURIComponent(server.code));
  await desk.refresh();
  assert.equal(page.url(), server.url);
  assert.equal((await session()).value, cookie.value);
  assert.deepEqual(desk.failures, []);
});

test("server login, authenticated AOS session, IPP motion, reconnect and disconnect", {
  timeout: 90000,
}, async (t) => {
  const desk = await room(t);
  const { page, server, failures, refresh } = desk;
  const { url, code } = server;
  for (const path of [
    "screen.json",
    "world.json",
    "apps.mjs",
    "apps.json",
    "areas.mjs",
    "shell.mjs",
    "agents.mjs",
    "agent-list.mjs",
    "notifications.mjs",
    "cyber-glass.mjs",
    "grid.js",
    "grid.wasm",
    "saira-text.ippf",
    "saira-wide.ippf",
    "jetbrains-mono.ippf",
    "icons.mjs",
    "aos_browser_bg.wasm",
    "ipp/runtime.wasm",
    "app.html",
    "aos?controller=browser-test:1",
  ])
    assert.equal((await fetch(new URL(path, url))).status, 401);
  assert.equal(
    (
      await fetch(new URL("/login", url), {
        method: "POST",
        body: code,
        headers: { Origin: "http://localhost:4321" },
      })
    ).status,
    401,
  );
  assert.equal(await page.locator("canvas").count(), 0);
  await page.fill("input", "wrong");
  await page.click("button[type=submit]");
  await page.waitForSelector("#error:not(:empty)");
  assert.equal((await page.context().cookies()).length, 0);
  const socket = await desk.login();
  const cookie = (await page.context().cookies()).find(
    (c) => c.name === "aos_session",
  );
  assert.ok(cookie.httpOnly && cookie.sameSite === "Strict");
  // A valid cookie alone does not admit a cross-origin control connection.
  const refused = await fetch(socket.url().replace("ws:", "http:"), {
    headers: {
      Cookie: `aos_session=${cookie.value}`,
      Origin: "http://localhost:4321",
    },
  });
  assert.equal(refused.status, 401);
  assert.ok(page.workers().some((w) => w.url().endsWith("/aos-worker.mjs")));
  assert.ok(
    page.workers().some((w) => w.url().endsWith("/ipp/wasm-worker.js")),
  );
  assert.deepEqual(await page.locator("canvas").boundingBox(), {
    x: 0,
    y: 0,
    width: 960,
    height: 680,
  });
  emptyShell(desk.current);
  assert.equal(
    await page.evaluate(
      () => performance.getEntriesByName(location.origin + "/grid.js").length,
    ),
    1,
  );
  assert.ok(!("model" in desk.current.scene));
  assert.equal(await page.locator("iframe").count(), 1);
  const resources = await desk
    .worker()
    .evaluate(() =>
      performance
        .getEntriesByType("resource")
        .map((r) => new URL(r.name).pathname),
    );
  assert.ok(resources.includes("/world.json"));
  assert.ok(
    !resources.includes("/apps.json") && !resources.includes("/screen.json"),
  );
  async function checkMotion(expected) {
    const sample = () =>
      page.screenshot({ clip: { x: 240, y: 170, width: 480, height: 340 } });
    const grid = await sample();
    await page.waitForTimeout(500);
    assert.equal(!grid.equals(await sample()), expected, "grid motion");
  }
  await checkMotion(true);
  // An HTTP-authenticated tab must still get approval for the build over
  // its own AOS link. It cannot continue on an obsolete or mismatched build.
  for (const [file, json, route] of [
    ["screen.json", { id: "obsolete" }, "#screen"],
    ["world.json", { id: "obsolete" }, ""],
    ["apps.json", { chat: { id: "obsolete" } }, "#chat"],
  ]) {
    const stale = await page.context().newPage();
    await stale.route(`**/${file}`, (route) => route.fulfill({ json }));
    await stale.goto(url + route);
    await stale.waitForSelector("#status a:visible");
    assert.match(
      await stale.locator("#status").textContent(),
      /AOS was updated\. Reload/,
    );
    assert.equal(await stale.locator(shellCanvas).count(), 0);
    if (file !== "apps.json")
      assert.ok(
        !stale.workers().some((w) => w.url().endsWith("/ipp/wasm-worker.js")),
      );
    await stale.close();
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.reload();
  await refresh();
  emptyShell(desk.current);
  await checkMotion(false);
  assert.equal(await page.locator("canvas").count(), 1);
  await server.close();
  // The Shell stays, says so once and still follows the camera.
  await page.waitForFunction(() =>
    window.frame.scene.overlay.parts.some((p) =>
      p.label?.startsWith("Connection lost"),
    ),
  );
  await desk.refresh();
  const { view } = desk.current.scene;
  await desk.key("ArrowLeft");
  assert.notDeepEqual(desk.current.scene.view, view);
  assert.equal(await page.locator("#status a:visible").count(), 0);
  assert.deepEqual(failures, []);
});

test("a silent authorization peer is connected again without a build poll", {
  timeout: 60000,
}, async (t) => {
  const desk = await room(t);
  await desk.login();
  await desk.worker().evaluate(() => {
    const host = globalThis.testHost;
    const call = host.call.bind(host);
    globalThis.polls = 0;
    host.call = (to, type, ...args) => {
      if (to === "/server/session" && type === "get-state") globalThis.polls++;
      return call(to, type, ...args);
    };
    // Simulate a half-open connection. No packets reach the receiver, but
    // the browser sees no close event and outgoing sends still succeed.
    host.peers.get("/server").ws.onmessage = null;
  });
  const { page } = desk;
  await page.waitForFunction(() =>
    window.frame.scene.overlay.parts.some((p) =>
      p.label?.startsWith("Connection lost"),
    ),
  );
  await page.waitForFunction(
    () =>
      !window.frame.scene.overlay.parts.some((p) =>
        p.label?.startsWith("Connection lost"),
      ),
  );
  assert.equal(await page.locator("#status a:visible").count(), 0);
  // Once, for the link that was opened again.
  assert.equal(await desk.worker().evaluate(() => globalThis.polls), 1);
});

test("the empty Shell has one list, which opens, pages and leads to Access control", {
  timeout: 90000,
}, async (t) => {
  const desk = await room(t);
  const { page, call, press, key } = desk;
  await desk.login();
  emptyShell(desk.current);
  const labels = () => desk.current.scene.overlay.parts.map((p) => p.label);
  const has = (action) =>
    desk.current.scene.controls.some((c) => c.action === action);
  const persistent = async () =>
    (await call(shellActor, "get-state")).state.persistent;
  assert.deepEqual(await persistent(), []);
  // This server runs no agents, so the list has only windows.
  assert.ok(labels().includes("Windows") && !labels().includes("Agents"));
  const initial = desk.current.scene.view;
  await press("menu:agents");
  assert.equal(desk.current.scene.overlay.menu, "agents");
  assert.ok(labels().includes("Nothing is open"));
  assert.ok(!has("agents:new") && !has("agents:all") && has("agents:access"));
  // A press on the panel itself reaches nothing behind it.
  const panel = desk.current.scene.controls.find((c) => c.action === "");
  await page.mouse.click(panel.x + 20, panel.y + 8);
  await desk.next("screen.press");
  assert.equal(desk.current.scene.overlay.menu, "agents");
  await key("Escape");
  emptyShell(desk.current);
  await press("menu:agents");
  await press("menu:agents");
  emptyShell(desk.current);
  await press("menu:agents");
  await press("agents:access");
  await page.getByRole("dialog", { name: "Access control" }).waitFor();
  await page.keyboard.press("Escape");
  await desk.refresh();
  emptyShell(desk.current);
  assert.deepEqual(desk.current.scene.view, initial);
  // More windows than fit come in pages. None of them is out of reach.
  await page.setViewportSize({ width: 700, height: 300 });
  await desk.next("screen.layout");
  const windows = [];
  for (let i = 0; i < 4; i++)
    windows.push(
      (
        await call("/world", "world.allocate", {
          width: 2,
          depth: 2,
          title: `Window ${i}`,
        })
      ).address,
    );
  await desk.key("Home");
  await press("menu:agents");
  const found = new Set();
  for (let i = 0; i < 6 && found.size < windows.length; i++) {
    for (const { action, y, height } of desk.current.scene.controls)
      if (action.startsWith("window:")) {
        found.add(action.slice(7));
        assert.ok(y + height <= 300, action);
      }
    if (found.size < windows.length) await press("agents:more");
  }
  assert.deepEqual([...found].sort(), windows.sort());
  const last = desk.current.scene.controls.find((c) =>
    c.action.startsWith("window:"),
  );
  await press(last.action);
  assert.equal(desk.current.scene.overlay.active, last.action.slice(7));
  assert.equal(desk.current.scene.overlay.menu, null);
  assert.notDeepEqual(desk.current.scene.view, initial);
  for (const address of windows) await call(address, "world.release");
  await call("/apps/notifications", "notifications.post", {
    text: "Connected",
  });
  await page.waitForFunction(() =>
    window.frame.scene.controls.some((c) => c.action === "clear:1"),
  );
  await desk.refresh();
  assert.deepEqual(await persistent(), ["/apps/notifications"]);
  const notice = desk.current.scene.controls.find(
    (c) => c.action === "clear:1",
  );
  // Nothing is in the corner, so the message has it.
  assert.ok(notice.y < 60);
  await press("clear:1");
  assert.deepEqual(desk.failures, []);
});

// Compile the extra actor only for tests that exercise a second Area or
// sample the glass shader. It has no production launcher or catalog entry.
const probeAddress = "/apps/probe";
let probeBuild;
async function openProbe(desk) {
  probeBuild ??= compileUI("browser", "scripts/js/ipp-world-fixture");
  await spawnApp(desk, probeAddress, await probeBuild);
}
async function spawnApp(desk, address, bytes) {
  await desk.worker().evaluate(
    async ([address, build]) => {
      const host = globalThis.testHost;
      const { role } = await import("/areas.mjs");
      const manager = "/world",
        shell = "/world/shell",
        notifications = "/apps/notifications";
      // One that opens again has its roles already.
      globalThis.probeGrants ??= {};
      const known = globalThis.probeGrants[address];
      const grants = known ?? [];
      globalThis.probeGrants[address] = grants;
      const needed = [
        [manager, "world.allocate"],
        [shell, "shell.contribute"],
        [notifications, "notifications.post"],
      ];
      for (const [resource, action] of known ? [] : needed) {
        const record = await host.call(
          host.namespace + "/_registry",
          "registry.describe",
          { address: resource },
        );
        grants.push(
          await role(host, "probe-" + record.description.actorType, record, [
            action,
          ]),
        );
      }
      await host.spawn(
        address,
        build,
        { manager, shell, notifications },
        { grants },
      );
    },
    [address, JSON.parse(bytes)],
  );
}

test("the application skill window handles projected clicks across a viewport change", {
  timeout: 90000,
}, async (t) => {
  const panel = JSON.parse(
    await compileUI(
      "browser",
      ".agents/skills/aos-build-application/assets/pane",
    ),
  );
  const root = await mkdtemp(join(tmpdir(), "aos-skill-pane-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Pin the starter for this test server alone.
  await cp("work/ipp-app/browser", root, { recursive: true });
  await writeFile(join(root, "apps.json"), JSON.stringify({ tally: panel }));
  const server = await startAppServer(root);
  t.after(() => server.close());
  const desk = await room(t, "#app/tally", { server });
  await desk.page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  assert.equal(desk.current.scene.areas[0].owner, "/apps/tally");
  const count = async () =>
    (await desk.call("/apps/tally", "get-state")).state.count;
  await desk.press("increment");
  assert.equal(await count(), 1);
  await desk.page.setViewportSize({ width: 390, height: 844 });
  await desk.next("screen.layout");
  await desk.press("increment");
  assert.equal(await count(), 2);
  assert.deepEqual(desk.failures, []);
});

test("the application skill starter renders in its own world and handles Shell actions", {
  timeout: 90000,
}, async (t) => {
  const build = await compileUI(
    "browser",
    ".agents/skills/aos-build-application/assets",
  );
  const desk = await room(t);
  await desk.page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  const address = "/apps/beacon";
  await spawnApp(desk, address, build);
  await desk.key("Home");
  const [area] = desk.current.scene.areas;
  assert.equal(area.owner, address);
  assert.equal(area.title, "Beacon");
  await desk.press("world:" + area.id);
  const high = async () => (await desk.call(address, "get-state")).state.high;
  assert.equal(await high(), false);
  await desk.press("toggle");
  assert.equal(await high(), true);
  await desk.press("menu:agents");
  await desk.press("viewpoint:signal");
  assert.ok(desk.current.scene.grid.pose);
  await desk.press("toggle");
  assert.equal(await high(), false);
  await desk.worker().evaluate((address) => {
    const host = globalThis.testHost;
    return host.stop(host.entries.get(address));
  }, address);
  assert.deepEqual((await desk.call("/world", "screen.snapshot")).areas, []);
  assert.deepEqual(desk.failures, []);
});

test("the IPP world manager gives applications distinct world actors and keeps ownership scoped", {
  timeout: 150000,
}, async (t) => {
  const desk = await room(t);
  const { page, press } = desk;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  const worker = desk.worker();
  const manager = "/world";
  const { call } = desk;
  const allocations = async () =>
    (await call(manager, "screen.snapshot")).areas;
  assert.deepEqual(await allocations(), []);
  const origin = await call(manager, "world.allocate", {
    x: -2,
    z: -2,
    width: 4,
    depth: 4,
  });
  assert.equal(origin.x, -2);
  assert.equal(origin.z, -2);
  const linked = await call(manager, "world.allocate", {
    x: 6,
    z: 0,
    width: 2,
    depth: 2,
    connectTo: origin.address,
    // Applications from before the line had one color still send this.
    connector: "#ffdd22",
  });
  assert.equal(linked.connector, undefined);
  const owners = async () => (await allocations()).map((a) => a.connectTo);
  assert.deepEqual(await owners(), [null, origin.address]);
  for (const connectTo of [linked.address, "/world/404"])
    await assert.rejects(
      call(linked.address, "world.configure", { connectTo }),
      /another live Area as its owner/,
    );
  // What belonged to it stays, without a line.
  await call(origin.address, "world.release");
  assert.deepEqual(await owners(), [null]);
  await call(linked.address, "world.release");
  assert.deepEqual(await allocations(), []);
  await openProbe(desk);
  await desk.key("c");
  const [initial, chat] = desk.current.scene.areas;
  assert.equal(chat.owner, "/apps/chat");
  assert.equal(initial.connectTo, null);
  const actorRecord = (address) =>
    call("/local/_registry", "registry.describe", { address });
  const app = await actorRecord(probeAddress);
  const instance = await actorRecord(initial.address);
  assert.equal(app.description.actorType, "probe");
  assert.equal(instance.description.actorType, "area");
  assert.equal(initial.owner, probeAddress);
  assert.match(initial.address, /^\/world\/\d+$/);
  assert.equal(initial.title, "Probe");
  assert.deepEqual((await call(initial.address, "get-state")).state, initial);
  await assert.rejects(actorRecord(`${manager}/probe`), /unknown actor/);
  const appGrants = async () =>
    (
      await call("/local/_auth", "auth.catalog", {
        subject: app.actor.id,
      })
    ).bindings.map((b) => b.scope.id);
  const instanceResource = instance.authorization.resource.id;
  assert.ok((await appGrants()).includes(instanceResource));
  assert.match(initial.world.id, /^\d+$/);
  assert.notDeepEqual(initial.world, desk.current.scene.camera.world);
  assert.equal(initial.elevation, 1.25);
  assert.equal(
    (await actorRecord(manager)).description.actorType,
    "world-manager",
  );
  assert.equal(await page.locator("iframe").count(), 3);

  const action = `world:${initial.id}`;
  const { x, y } = center(desk.current.scene, action);
  const sample = () =>
    page.screenshot({
      clip: {
        x: Math.floor(x) - 90,
        y: Math.floor(y) - 76,
        width: 180,
        height: 120,
      },
    });
  const before = await sample();
  // Connecting two instances requires no permission to control the peer.
  const link = { connectTo: chat.address };
  const connected = { ...initial, ...link };
  await call(probeAddress, "probe.configure", link);
  await desk.key("Home");
  assert.deepEqual(desk.current.scene.areas, [connected, chat]);
  assert.deepEqual((await call(initial.address, "get-state")).state, connected);
  assert.notDeepEqual(
    await sample(),
    before,
    "the connected glass sample changes",
  );
  await call(probeAddress, "probe.notify");
  await press(action);
  assert.equal(desk.current.scene.grid.active, initial.address);
  assert.equal(desk.current.scene.grid.pose, undefined);
  await press("menu:agents");
  await press("viewpoint:all");
  assert.ok(desk.current.scene.grid.pose);
  await desk.key("Home");

  // Even the trusted controller cannot act as the instance owner.
  for (const type of ["world.configure", "world.release"]) {
    await assert.rejects(call(initial.address, type), /does not own/);
  }
  await assert.rejects(call(manager, "area.release"), /Unknown Area/);
  await assert.rejects(
    call("/local/areas", "area.create", {
      ownerId: app.actor.id,
      grant: initial,
    }),
    /Only the World Manager/,
  );
  const fromApp = (to, type, payload = {}) =>
    worker.evaluate(
      ([from, to, type, payload]) => {
        const h = globalThis.testHost;
        return h.rpc(h.entries.get(from), to, type, payload);
      },
      [probeAddress, to, type, payload],
    );
  await assert.rejects(fromApp(manager, "area.release"), /PermissionDenied/);
  for (const [to, type] of [
    [manager, "area.reposition"],
    [initial.address, "screen.reposition"],
    [chat.address, "screen.reposition"],
  ])
    await assert.rejects(fromApp(to, type, { x: 2, z: 1 }), /PermissionDenied/);
  const shell = "/world/shell";
  assert.equal((await actorRecord(shell)).description.actorType, "shell");
  for (const [to, action] of [
    [manager, "screen.view"],
    [manager, "screen.active"],
    [shell, "shell.activate"],
    [shell, "shell.persist"],
    [shell, "shell.attention"],
    ["/local/services", "app.call"],
    [shell, "dialog.set"],
  ])
    await assert.rejects(
      fromApp(to, action, { instance: initial.address }),
      /PermissionDenied/,
    );
  await assert.rejects(
    fromApp(shell, "shell.contribute", { instance: chat.address }),
    /does not own/,
  );
  await assert.rejects(
    fromApp(shell, "shell.contribute", {
      instance: initial.address,
      viewpoints: [
        {
          id: "far",
          label: "Bad",
          target: [45, 0, 0],
          width: 10,
          height: 10,
          yaw: 25,
          pitch: 24,
        },
      ],
    }),
    /Invalid Area viewpoint/,
  );
  for (const change of [
    { x: -10, z: -1 },
    { elevation: 1.2 },
    { depth: 1.5 },
    { color: "invalid" },
    { title: " " },
    { state: "happy" },
    { work: { done: -1 } },
    { queued: { count: -1 } },
    { queued: { held: true } },
    { id: initial.id },
  ]) {
    await assert.rejects(call(probeAddress, "probe.configure", change));
  }
  assert.deepEqual(await allocations(), [connected, chat]);
  const changes = {
    width: 9,
    depth: 4,
    x: -11,
    z: 12,
    elevation: 2.5,
    color: "#c482ff",
    title: "Moved",
  };
  const changed = await call(probeAddress, "probe.configure", changes);
  assert.deepEqual(changed.allocation, { ...connected, ...changes });
  assert.deepEqual(
    (await call(initial.address, "get-state")).state,
    changed.allocation,
  );
  assert.ok(!instance.description.messages["world.focus"]);
  await assert.rejects(call(probeAddress, "probe.focus"));
  await desk.key("Home");
  await press("menu:agents");
  await press("viewpoint:all");
  const focused = await call(manager, "screen.snapshot");
  assert.equal(focused.grid.pose[0], changes.x + changes.width / 2);
  await desk.key("Home");

  // The same app can acquire a second instance without disturbing the first instance.
  const second = await fromApp(manager, "world.allocate", {
    width: 5,
    depth: 3,
  });
  assert.notEqual(second.address, initial.address);
  assert.notDeepEqual(second.world, initial.world);
  await fromApp(shell, "shell.contribute", {
    instance: second.address,
    widgets: [
      { anchor: "bottom-center", items: [{ text: "Second instance" }] },
    ],
  });
  const registered = (await call(shell, "get-state")).state;
  assert.equal(registered.active, initial.address);
  assert.ok(registered.contributors.includes(second.address));
  assert.equal(registered.viewpoints[0].id, "all");
  assert.ok(Number.isInteger(second.x) && Number.isInteger(second.z));
  const other = await call(manager, "world.allocate", { width: 2, depth: 2 });
  await assert.rejects(
    fromApp(other.address, "world.release"),
    /PermissionDenied/,
  );
  await assert.rejects(
    fromApp(second.address, "world.configure", changes),
    /free/,
  );
  const updated = await fromApp(second.address, "world.configure", {
    color: "#ffaa00",
    title: "Summary",
  });
  assert.deepEqual(await allocations(), [
    changed.allocation,
    chat,
    updated,
    other,
  ]);
  await call(probeAddress, "probe.close");
  await assert.rejects(actorRecord(initial.address), /unknown actor/);
  assert.ok(!(await appGrants()).includes(instanceResource));
  assert.deepEqual(await allocations(), [chat, updated, other]);
  await fromApp(second.address, "world.release");
  await assert.rejects(actorRecord(second.address), /unknown actor/);
  const reopened = await call(probeAddress, "probe.open");
  assert.notDeepEqual(reopened.allocation.world, initial.world);
  assert.notEqual(reopened.allocation.address, initial.address);
  await call(other.address, "world.release");
  await assert.rejects(actorRecord(other.address), /unknown actor/);
  await worker.evaluate((address) => {
    const host = globalThis.testHost;
    return host.stop(host.entries.get(address));
  }, probeAddress);
  await assert.rejects(
    actorRecord(reopened.allocation.address),
    /unknown actor/,
  );
  assert.deepEqual(await allocations(), [chat]);
  await desk.key("Home");
  assert.deepEqual(desk.current.scene.areas, [chat]);
  assert.equal(await page.locator("iframe").count(), 2);
  await press("menu:agents");
  await press("window:" + chat.address);
  assert.equal(desk.current.scene.grid.active, chat.address);
  await desk.key("c");
  assert.deepEqual(await allocations(), []);
  const notices = (await call("/apps/notifications", "get-state")).state.items;
  assert.equal(notices.length, 1);
  assert.equal(notices[0].source, probeAddress);
  assert.deepEqual(desk.current.scene.overlay.active, null);
  for (const item of notices) await press("clear:" + item.id);
  emptyShell(desk.current);
  assert.deepEqual(desk.failures, []);
});

test("Shell swaps foreground contributions without moving the camera and keeps background notifications", {
  timeout: 150000,
}, async (t) => {
  const desk = await room(t, "#world", { chatFixture: true });
  const { page, press, call, key, next } = desk;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  await openProbe(desk);
  await key("c");
  const scene = () => desk.current.scene;
  const [probe, chat] = scene().areas;
  const shell = "/world/shell",
    notifications = "/apps/notifications";
  const state = async (address) => (await call(address, "get-state")).state;
  const has = (action) =>
    scene().overlay.controls.some((c) => c.action === action);
  const home = scene().view;
  assert.equal((await state(shell)).active, chat.address);
  assert.ok(has("menu:agents") && !has("select"));
  assert.equal((await state(shell)).viewpoints[0].label, "Chat");
  assert.ok(!has("viewpoint:chat"));
  await press("menu:agents");
  assert.ok(has("viewpoint:chat"));
  await key("Escape");
  assert.ok(!has("viewpoint:chat"));
  assert.deepEqual(scene().view, home);
  const sample = () =>
    page.screenshot({ clip: { x: 490, y: 250, width: 450, height: 280 } });
  const dim = await sample();
  await press("world:" + probe.id);
  assert.equal(scene().grid.active, probe.address);
  assert.notDeepEqual(await sample(), dim);
  assert.equal((await state(shell)).active, probe.address);
  assert.ok(has("select"));
  const field = shellEditor(desk);
  await field.fill("Signal name");
  await field.press("Enter");
  await next("screen.input");
  assert.equal((await state(probe.owner)).label, "Signal name");
  await field.wait("");
  await field.press("Escape");
  assert.deepEqual(scene().view, home);
  await press("select");
  assert.equal((await state(shell)).viewpoints[1].label, "Glass");
  assert.deepEqual(scene().view, home);
  await press("menu:agents");
  await press("viewpoint:detail");
  const pose = scene().grid.pose;
  assert.equal(pose[0], probe.x + 5.5);
  await press("select");
  assert.equal((await state(shell)).viewpoints[1].label, "Base");
  assert.deepEqual(scene().grid.pose, pose);
  await key("ArrowRight");
  const moved = scene().grid.pose;
  assert.notDeepEqual(moved, pose);
  // The list flies to what it opens. Chat itself is behind its agents.
  await press("menu:agents");
  assert.ok(has("window:" + probe.address) && !has("window:" + chat.address));
  await press("agents:all");
  const flown = scene().grid.pose;
  assert.notDeepEqual(flown, moved);
  assert.equal(scene().overlay.active, chat.address);
  assert.ok(!has("select"));
  assert.equal((await state(shell)).viewpoints[0].label, "Chat");

  // Exercise a modal on an independent, controller-owned test instance.
  const { address: instance } = await call("/world", "world.allocate", {
    width: 2,
    depth: 2,
    title: "Sample",
  });
  const tray = (...items) =>
    call(shell, "shell.contribute", {
      instance,
      widgets: [{ anchor: "top-right", layout: "tray", items }],
    });
  const bell = { icon: "bell", text: "Notices", action: "notices" };
  await assert.rejects(tray({ ...bell, badge: -1 }), /Invalid tray/);
  await assert.rejects(tray({ ...bell, icon: "shield" }), /Invalid tray/);
  await tray(
    { ...bell, badge: "dot" },
    { icon: "history", text: "History", action: "past", badge: 9 },
    { icon: "write", text: "Drafts", action: "drafts", badge: 10 },
    { icon: "check", text: "Done", action: "done", badge: 0 },
  );
  const dialog = {
    title: "Continue?",
    rows: [
      [
        { text: "Cancel", action: "cancel" },
        { text: "OK", action: "ok", tone: "primary" },
      ],
    ],
  };
  await assert.rejects(
    call(shell, "dialog.set", { instance, dialog }),
    /requires the active application/,
  );
  await call(shell, "shell.activate", { instance });
  await page.waitForFunction(() =>
    window.frame.scene.controls.some((c) => c.action === "drafts"),
  );
  await desk.refresh();
  const trayParts = scene().overlay.parts;
  // A number is what an application says. This light is only for what waits.
  assert.ok(trayParts.some((p) => p.h === 16 && p.color === palette.text));
  assert.ok(!trayParts.some((p) => p.color === palette.waits));
  assert.ok(trayParts.some((p) => p.label === "9"));
  assert.ok(trayParts.some((p) => p.label === "9+"));
  assert.ok(!trayParts.some((p) => p.label === "0"));
  const trayButtons = scene().controls.filter((c) => c.tip);
  assert.ok(trayButtons.some((c) => c.tip === "Drafts (10)"));
  for (const button of trayButtons) {
    assert.ok(button.x >= 0 && button.x + button.width <= 960);
    assert.ok(
      !trayButtons.some(
        (other) =>
          other !== button &&
          other.y === button.y &&
          other.x < button.x + button.width &&
          button.x < other.x + other.width,
      ),
    );
  }
  await call(shell, "dialog.set", { instance, dialog });
  await page.waitForFunction(() => window.frame.scene.overlay.modal);
  await desk.refresh();
  assert.ok(scene().controls.every((c) => c.anchor === "dialog"));
  const finishes = scene().overlay.parts.map((part) => part.finish);
  for (const name of ["dialog", "key", "primary"])
    assert.ok(finishes.includes(name), name);
  await page.mouse.click(10, 10);
  await next("screen.press");
  assert.ok(scene().overlay.modal);
  await key("Escape");
  assert.equal(scene().overlay.modal, false);
  await call(instance, "world.release");
  await call(notifications, "notifications.post", { text: "Connected" });
  await call(probe.owner, "probe.notify");
  await page.waitForFunction(
    () =>
      window.frame.scene.overlay.controls.filter((c) =>
        c.action.startsWith("clear:"),
      ).length === 2,
  );
  await desk.refresh();
  const { items } = await state(notifications);
  assert.equal(items[0].source, probe.owner);
  assert.deepEqual((await state(shell)).persistent, [
    readingActor,
    notifications,
  ]);
  assert.deepEqual(scene().grid.pose, flown);
  await press("menu:agents");
  await press("window:" + probe.address);
  const stack = scene().overlay.controls.filter((c) =>
    c.action.startsWith("clear:"),
  );
  assert.equal(stack.length, 2);
  const eye = scene().overlay.controls.find((c) => c.owner === readingActor);
  assert.equal(stack[0].anchor, "top-right");
  assert.ok(eye.y + eye.height < stack[0].y && stack[0].x > 480);
  assert.ok(stack[0].y + stack[0].height < stack[1].y);
  await press(stack[0].action);
  assert.ok(!has(stack[0].action) && has(stack[1].action));
  assert.equal(scene().grid.active, probe.address);
  await key("Home");
  await page.mouse.click(50, 565);
  await next("screen.press");
  assert.equal(scene().overlay.active, null);
  assert.ok(has(stack[1].action) && !has("select"));
  await press("new");
  assert.equal(scene().grid.active, chat.address);
  assert.deepEqual(scene().view, home);
  await waitForOptions(desk);
  // Revoking a grant retires live contributions even while an app is idle.
  const resource = (
    await call("/local/_registry", "registry.describe", { address: shell })
  ).authorization.resource.id;
  const revoke = async (address) => {
    const subject = (
      await call("/local/_registry", "registry.describe", { address })
    ).actor.id;
    const { bindings } = await call("/local/_auth", "auth.catalog", {
      subject,
    });
    for (const grant of bindings.filter((b) => b.scope.id === resource))
      await call("/local/_auth", "auth.roles.revoke", { binding: grant.id });
  };
  await revoke(notifications);
  await page.waitForFunction(
    () =>
      !window.frame.scene.overlay.controls.some((c) =>
        c.action.startsWith("clear:"),
      ),
  );
  await next();
  assert.ok(!has(stack[1].action));
  await revoke(chat.owner);
  for (let n = 0; n < 100 && (await state(shell)).viewpoints.length; n++)
    await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual((await state(shell)).viewpoints, []);
  await press("create");
  assert.ok(desk.current.selected);
  assert.deepEqual(desk.failures, []);
});

test("an optional actor opens and retires without leaving decorations", {
  timeout: 90000,
}, async (t) => {
  const desk = await room(t, "#app/activity", { chatFixture: true });
  await desk.login();
  emptyShell(desk.current, { reading: true });
  await desk.page.keyboard.press("z");
  await desk.key("Home");
  emptyShell(desk.current, { reading: true });
  for (let i = 0; i < 2; i++) {
    await desk.key("c");
    assert.deepEqual(
      desk.current.scene.areas.map((a) => a.owner),
      ["/apps/chat"],
    );
    await desk.key("c");
    assert.deepEqual(desk.current.scene.areas, []);
    emptyShell(desk.current, { reading: true });
  }
  assert.equal(await desk.page.locator("iframe").count(), 1);
  assert.deepEqual(desk.failures, []);
});

test("a single pinned actor can use the world without a companion", {
  timeout: 60000,
}, async (t) => {
  // In neon the light over the ground moves, and this compares still pictures.
  const desk = await room(t, "?fx=day#app/chat", { chatFixture: true });
  // Exercise an unavailable publication after the real actor has already
  // created a chat. Only the frame request may be repeated.
  await desk.page.route("**/ipp/host-presentation.js", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body:
        (await response.text()) +
        `
      const frame=HostPresentation.prototype.frame;
      HostPresentation.prototype.frame=function(...args){
        if(globalThis.dropFrame){
          globalThis.dropFrame=false;
          throw new PresentationError("unavailable");
        }
        return frame.apply(this,args);
      };`,
    });
  });
  await desk.login();
  assert.deepEqual(
    desk.current.scene.areas.map((a) => a.owner),
    ["/apps/chat"],
  );
  await desk.press("new");
  await waitForOptions(desk);
  await desk.page.evaluate(() => {
    window.dropFrame = true;
  });
  await desk.press("create");
  assert.equal(
    (await desk.call("/server/session", "chat.list")).chats.length,
    1,
  );
  assert.equal(await desk.page.evaluate(() => window.dropFrame), false);
  // Check real pixels as well as the reported pose. A second flight must
  // put the opaque chat window back under the same projected control.
  const { x, y } = center(desk.current.scene, "chats");
  const sample = async () => [
    ...(await desk.page.screenshot({
      clip: {
        x: Math.round(x) - 8,
        y: Math.round(y) - 8,
        width: 60,
        height: 16,
      },
    })),
  ];
  // The canvas redraws its text while the camera zooms, so the edges of the
  // letters may differ a little. Find how far the picture moved instead.
  const compare = (a, b) =>
    desk.page.evaluate(
      async (images) => {
        const [from, to] = await Promise.all(
          images.map(async (bytes) => {
            const bitmap = await createImageBitmap(
              new Blob([new Uint8Array(bytes)], { type: "image/png" }),
            );
            const { width, height } = bitmap;
            const context = new OffscreenCanvas(width, height).getContext("2d");
            context.drawImage(bitmap, 0, 0);
            bitmap.close();
            return context.getImageData(0, 0, width, height);
          }),
        );
        const { width, height } = from;
        const peak = Math.max(...from.data.filter((_, i) => i % 4 < 3));
        let best;
        for (let dy = -2; dy <= 2; dy++)
          for (let dx = -2; dx <= 2; dx++) {
            let sum = 0;
            for (let row = 2; row < height - 2; row++)
              for (let column = 2; column < width - 2; column++) {
                const i = 4 * (row * width + column);
                const j = 4 * ((row + dy) * width + column + dx);
                for (let k = 0; k < 3; k++)
                  sum += Math.abs(from.data[i + k] - to.data[j + k]);
              }
            const difference = sum / (3 * (width - 4) * (height - 4));
            if (!best || difference < best.difference)
              best = { dx, dy, difference };
          }
        return { ...best, peak };
      },
      [a, b],
    );
  // The new window fades in. Its white symbol tells when it is there.
  let before = await sample();
  for (let shown = false, i = 0; !shown; i++) {
    assert.ok(i < 40, "The chat window never appeared");
    await desk.page.waitForTimeout(250);
    const now = await sample();
    const { difference, peak } = await compare(now, before);
    shown = difference === 0 && peak > 200;
    before = now;
  }
  await desk.key("1");
  assert.ok(desk.current.scene.grid.pose);
  await desk.page.waitForTimeout(900);
  const away = await compare(before, await sample());
  assert.ok(away.difference > 10, JSON.stringify(away));
  await desk.key("Home");
  await desk.page.waitForTimeout(900);
  const back = await compare(before, await sample());
  assert.ok(
    back.dx === 0 && back.dy === 0 && back.difference < 8,
    `Home restores the rendered chat window to its hit target: ${JSON.stringify(back)}`,
  );
  assert.deepEqual(desk.failures, []);
});

test("the standalone benchmark route keeps a separate canvas without the grid manager", {
  timeout: 60000,
}, async (t) => {
  const desk = await room(t, "#screen");
  await desk.login();
  assert.deepEqual(desk.current.outputs, ["canvas"]);
  assert.equal((await desk.press(colors.amber)).selected, 1);
  assert.equal(
    await desk.page.evaluate(
      () => performance.getEntriesByName(location.origin + "/grid.js").length,
    ),
    0,
  );
  await assert.rejects(
    desk.call("/local/_registry", "registry.describe", { address: "/world" }),
    /unknown actor/,
  );
  assert.deepEqual(desk.failures, []);
});

test("the light is set by pointer and keys, and this browser remembers it", {
  timeout: 90000,
}, async (t) => {
  const desk = await room(t, "#world");
  const { page, key, press } = desk;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  const kept = () =>
    page.evaluate(() => JSON.parse(localStorage.getItem("aos-light") ?? "{}"));
  /** Waits until the World has this light too. */
  const light = async (expected) => {
    for (let n = 0; n < 60; n++) {
      await desk.refresh();
      const { beacon, neon, room, glow } = desk.current.scene.grid;
      const now = { beacon, neon, room, glow };
      if (Object.keys(expected).every((name) => now[name] === expected[name]))
        return;
      await page.waitForTimeout(50);
    }
    assert.fail(`${JSON.stringify(desk.current.scene.grid)}`);
  };
  const of = (test) => {
    const found = desk.current.scene.controls.find(
      ({ light }) => light && test(light),
    );
    assert.ok(found, String(test));
    return found;
  };
  const click = async (test) => {
    const { x, y, width, height } = of(test);
    await page.mouse.click(x + width / 2, y + height / 2);
  };
  await light({ beacon: false, neon: true, room: 1, glow: 1 });

  // The same key turns the beacon on and off, and so does its row.
  await page.keyboard.press("l");
  await light({ beacon: true });
  await page.keyboard.press("l");
  await light({ beacon: false });
  await press("menu:light");
  await click(({ beacon }) => beacon === true);
  await light({ beacon: true });

  // A dial follows the pointer, also outside of its own bounds.
  const dial = of(({ dial }) => dial === "room");
  await page.mouse.move(dial.x + dial.width / 2, dial.y + 15);
  await page.mouse.down();
  await page.mouse.move(dial.x - 90, dial.y + 60, { steps: 5 });
  await page.mouse.up();
  await light({ room: 0.15, glow: 1 });
  // The arrow keys move the dial that has the focus, and not the camera.
  const { camera } = desk.current.scene;
  for (const name of ["ArrowDown", "ArrowDown", "ArrowLeft", "ArrowLeft"])
    await page.keyboard.press(name);
  await light({ room: 0.15, glow: 0.9 });
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowRight");
  await light({ room: 0.2, glow: 0.9 });
  assert.deepEqual(desk.current.scene.camera, camera);
  await click(({ neon }) => neon === false);
  await light({ neon: false });
  assert.ok(
    !desk.current.scene.controls.some(({ light }) => light?.scheme),
    "the plain look has no schemes",
  );
  await key("Escape");
  const mine = { neon: false, beacon: true, room: 0.2, glow: 0.9 };
  assert.deepEqual(await kept(), mine);

  // All of it is there again, and another scheme opens the page anew.
  await page.reload();
  await page.waitForFunction(() => window.frame?.scene);
  await light(mine);
  await page.keyboard.press("b");
  await light({ neon: true });
  await press("menu:light");
  const reloaded = page.waitForEvent("load");
  await click(({ scheme }) => scheme === "purple");
  await reloaded;
  await page.waitForFunction(() => window.frame?.scene);
  await light({ ...mine, neon: true });
  assert.deepEqual(await kept(), { ...mine, neon: true, scheme: "purple" });
  assert.deepEqual(desk.failures, []);
});

test("Cyber Glass starts in neon, B switches to the plain look and the Shell stays sharp", {
  timeout: 90000,
}, async (t) => {
  const desk = await room(t, "?scheme=purple#world");
  const { page, next, call } = desk;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  await openProbe(desk);
  const area = await call("/world", "world.allocate", {
    x: -14,
    z: -2,
    width: 10,
    depth: 4,
    elevation: 1.75,
    color: palette.accent,
  });
  await call("/world/shell", "shell.activate", { instance: area.address });
  await call("/world", "world.allocate", {
    x: -10,
    z: 6,
    width: 20,
    depth: 4,
    elevation: 0.75,
    color: palette.accent,
  });
  await desk.key("Home");
  const { camera, view, grid } = desk.current.scene;
  assert.equal(grid.bloom, true);
  assert.equal(grid.neon, true);
  // Measure actual light in the World.
  const light = async (clip, inspectEdge = false) => {
    const png = await page.screenshot({ clip });
    return page.evaluate(
      async ([data, edge]) => {
        const bitmap = await createImageBitmap(
          new Blob([data], { type: "image/png" }),
        );
        const { width, height } = bitmap;
        const ctx = new OffscreenCanvas(width, height).getContext("2d");
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
        const pixels = ctx.getImageData(0, 0, width, height).data;
        if (!edge)
          return pixels.reduce((sum, c) => sum + c, 0) / (width * height);
        const mean = (i) => (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3;
        const peaks = [];
        let maxStep = 0;
        for (let x = 0; x < width; x++) {
          let peak = 0;
          for (let y = 0; y < height; y++) {
            const i = 4 * (y * width + x);
            peak = Math.max(peak, mean(i));
            if (x > 0)
              maxStep = Math.max(maxStep, Math.abs(mean(i) - mean(i - 4)));
          }
          peaks.push(peak);
        }
        return { peaks, maxPeak: Math.max(...peaks), maxStep };
      },
      [new Uint8Array(png), inspectEdge],
    );
  };
  const world = () => light({ x: 40, y: 170, width: 880, height: 375 });
  // The address asks for the scheme with violet glass. Only neon has schemes, so
  // the plain look is teal. This is a piece of a button without text.
  const glass = async () => {
    const at = await picture(page);
    let violet = 0;
    for (let y = 16; y < 23; y++)
      for (let x = 75; x < 135; x++) violet += at(x, y)[0] - at(x, y)[1];
    return violet > 0 ? "violet" : "teal";
  };
  // The look of a panel needs a shader of its own, which takes a moment once.
  const wears = async (expected) => {
    for (let n = 0; n < 40 && (await glass()) !== expected; n++)
      await page.waitForTimeout(50);
    assert.equal(await glass(), expected);
  };
  /** How many pixels of its label are light. */
  const letters = async () => {
    const at = await picture(page);
    let count = 0;
    for (let y = 24; y < 46; y++)
      for (let x = 62; x < 190; x++) if (Math.min(...at(x, y)) > 150) count++;
    return count;
  };
  const calls = desk.current.drawCalls;
  const toggle = async (neon) => {
    await page.keyboard.press("b");
    await next("screen.effects");
    const { scene } = desk.current;
    assert.deepEqual(scene.camera, camera);
    assert.deepEqual(scene.view, view);
    assert.deepEqual(scene.grid, { ...grid, neon });
    assert.equal(desk.current.drawCalls, calls, "no mirrored geometry");
  };
  const glow = await world();
  await wears("violet");
  const label = await letters();
  assert.ok(label > 100, `${label} pixels of text`);
  await toggle(false);
  await wears("teal");
  assert.ok(Math.abs(glow - (await world())) > 1, "the World changes");
  const plain = await letters();
  assert.ok(Math.abs(plain - label) < 0.1 * label, `${label} and ${plain}`);
  await toggle(true);
  await wears("violet");
  assert.ok(Math.abs((await world()) - glow) < 0.1, "neon restored");
  // The edges below are measured without the haze of the tubes.
  await toggle(false);

  await page.setViewportSize({ width: 1380, height: 855 });
  await next("screen.layout");

  // A seam crosses the front face of the test floor.
  const seam = await light({ x: 217, y: 366, width: 11, height: 8 }, true);
  assert.ok(seam.maxStep > 8, "missing vertical floor seam");

  // At 0.25 degrees of yaw the bottom of the floor crosses a pixel row.
  // Check a narrow strip through that transition, clear of the end caps.
  // Every tile needs a continuous rim with a smooth gradient, so simply dropping
  // it cannot pass the test. Only the narrow gaps between the tiles are dark.
  // Below them the strip would reach the ground, whose tiles have edges too.
  await page.mouse.move(600, 150);
  await page.mouse.down();
  await page.mouse.move(667, 150);
  await page.mouse.up();
  await next("screen.navigate");
  assert.equal(desk.current.scene.grid.pose[3], 0.25);
  const edge = await light({ x: 65, y: 424, width: 405, height: 5 }, true);
  const darkest = Math.min(...edge.peaks);
  assert.ok(edge.maxPeak > darkest + 25, "the front of the floor has a rim");
  const runs = [];
  for (const [i, peak] of edge.peaks.entries()) {
    const lit = peak > (darkest + edge.maxPeak) / 2;
    if (runs.at(-1)?.lit !== lit) runs.push({ lit, start: i, length: 0 });
    runs.at(-1).length++;
  }
  // The outermost column of a tile blends into the gap beside it.
  for (const run of runs) {
    const inside = edge.peaks.slice(run.start + 1, run.start + run.length - 1);
    run.step = Math.max(
      0,
      ...inside.slice(1).map((p, i) => Math.abs(p - inside[i])),
    );
  }
  const tiles = runs.filter((r) => r.lit);
  const gaps = runs.filter((r) => !r.lit);
  const found = JSON.stringify(runs);
  assert.equal(gaps.length, 9, `gaps between the tiles: ${found}`);
  assert.ok(
    gaps.every((r) => r.length <= 4),
    `missing floor highlight: ${found}`,
  );
  assert.ok(
    tiles.every((r) => r.step < 55),
    `jagged floor edge: ${found}`,
  );
  assert.deepEqual(desk.failures, []);
});

test("Area drags snap live worlds, keep the camera fixed and respect occupied cells", {
  timeout: 90000,
}, async (t) => {
  const desk = await room(t, "#app/chat", { chatFixture: true });
  const { page, key, call, next } = desk;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  const scene = () => desk.current.scene;
  const [chat] = scene().areas;
  const linked = await call("/world", "world.allocate", {
    x: chat.x + chat.width + 1,
    z: chat.z,
    width: 2,
    depth: 2,
    connectTo: chat.address,
  });
  await key("Home");
  const before = scene();
  const button = center(before, "new");
  const [tx, ty, tz, yaw, pitch, h] = before.view;
  const a = (yaw * Math.PI) / 180,
    b = (pitch * Math.PI) / 180;
  const scale = 680 / h;
  // Grab the front rim, below the window, at the oblique home angle.
  const rim = (dx, dz) => {
    const x = chat.x + chat.width / 2 + dx - tx;
    const z = chat.z + chat.depth + dz - tz;
    return [
      480 + scale * (Math.cos(a) * x - Math.sin(a) * z),
      340 +
        scale *
          (Math.sin(b) * (Math.sin(a) * x + Math.cos(a) * z) -
            Math.cos(b) * (chat.elevation - 0.25 - ty)),
    ];
  };
  await page.mouse.move(...rim(0, 0));
  assert.equal(
    await page
      .locator("canvas")
      .first()
      .evaluate((c) => c.style.cursor),
    "move",
  );
  await page.mouse.down();
  const move = async (dx, dz, x, z) => {
    await page.mouse.move(...rim(dx, dz));
    await next("screen.reposition");
    const expected = { ...chat, x: chat.x + x, z: chat.z + z };
    assert.deepEqual(scene().areas, [expected, linked]);
    assert.deepEqual(scene().view, before.view);
    assert.deepEqual((await call(chat.address, "get-state")).state, expected);
  };
  await move(-2.2, -1.8, -2, -2);
  await move(3, 0, -2, -2); // overlapping the linked Area
  await move(1, 0, 1, 0); // touching its edge is allowed
  // Setting it down only ends the animation. Being held is not state.
  await page.mouse.up();
  await next("screen.reposition");
  assert.deepEqual(
    (await call(chat.address, "get-state")).state,
    scene().areas[0],
  );
  assert.notDeepEqual(center(scene(), "new"), button);
  const placed = scene().areas[0];
  assert.deepEqual(
    await call(chat.address, "screen.reposition", { x: 31, z: 0 }),
    placed,
  );
  await desk.press("new");
  await waitForOptions(desk);
  assert.deepEqual(scene().areas[0], placed);
  assert.deepEqual(desk.failures, []);
});

test("touch moves an Area in plan view and new apps can open around it", {
  timeout: 90000,
}, async (t) => {
  const desk = await room(t, "#app/chat", {
    chatFixture: true,
    hasTouch: true,
  });
  const { page, key, call } = desk;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 390, height: 844 });
  await desk.login();
  await key("p");
  const {
    areas: [chat],
    view,
    overlay,
  } = desk.current.scene;
  const grab = center(desk.current.scene, "world:" + chat.id);
  const cell = 844 / view[5];
  const input = await page.context().newCDPSession(page);
  const touch = (type, dx, dz) =>
    input.send("Input.dispatchTouchEvent", {
      type,
      touchPoints:
        type === "touchEnd"
          ? []
          : [{ x: grab.x + dx * cell, y: grab.y + dz * cell, id: 1 }],
    });
  await touch("touchStart", 0, 0);
  await touch("touchMove", -3, 3);
  await touch("touchEnd");
  await desk.next("screen.reposition");
  const moved = { ...chat, x: chat.x - 3, z: chat.z + 3 };
  assert.deepEqual(desk.current.scene.areas, [moved]);
  assert.deepEqual(desk.current.scene.view, view);
  assert.equal(desk.current.scene.overlay.active, overlay.active);
  await assert.rejects(
    call("/world", "world.allocate", {
      x: moved.x,
      z: moved.z,
      width: 2,
      depth: 2,
    }),
    /free, whole-cell/,
  );
  await call("/world", "world.allocate", { width: 20, depth: 4 });
  const { areas } = await call("/world", "screen.snapshot");
  assert.deepEqual(
    areas.find((a) => a.id === chat.id),
    moved,
  );
  const added = areas.find((a) => a.id !== chat.id);
  assert.ok(
    added.x + added.width <= moved.x ||
      moved.x + moved.width <= added.x ||
      added.z + added.depth <= moved.z ||
      moved.z + moved.depth <= added.z,
    "a new Area leaves the moved one alone",
  );
  await key("Home");
  await desk.press("world:" + chat.id);
  assert.equal(desk.current.scene.overlay.active, chat.address);
  assert.deepEqual(desk.failures, []);
});

test("camera jumps leave actor surfaces interactive across gestures and resize", {
  timeout: 90000,
}, async (t) => {
  const desk = await room(t, "#app/chat", { chatFixture: true });
  await desk.page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  const { page, press, next, key } = desk;
  const home = await page.screenshot();
  // Start navigation on the host grid. GUI presses and drags belong to
  // their surface, even after jumping the camera to the application.
  const camera = desk.current.scene.camera;
  const drag = async (button, dx, dy) => {
    const x = dx < 0 ? 22 : 90;
    await page.mouse.move(x, 100);
    await page.mouse.down({ button });
    await page.mouse.move(x + dx, 100 + dy);
    await page.mouse.up({ button });
    await next("screen.navigate");
    assert.equal(desk.current.action, "screen.navigate");
    assert.deepEqual(desk.current.scene.camera, camera);
    return desk.current.scene.grid.pose;
  };
  const orbit = await drag("left", 135, 32);
  assert.ok(orbit[3] < 0 && orbit[4] > 27);
  const pan = await drag("right", 35, -20);
  assert.notDeepEqual(pan.slice(0, 3), orbit.slice(0, 3));
  await page.mouse.wheel(0, -100);
  await next("screen.navigate");
  const previous = desk.current.scene.grid;
  assert.ok(previous.pose[5] < pan[5]);
  await key("1");
  const jumped = desk.current.scene.grid;
  assert.ok(jumped.pose[5] < previous.pose[5]);
  assert.deepEqual({ ...jumped, pose: previous.pose }, previous);
  assert.deepEqual(desk.current.scene.camera, camera);
  assert.ok(desk.current.outputs.includes("camera"));
  const before = await page.screenshot();
  assert.notDeepEqual(before, home);
  const newButton = center(desk.current.scene, "new");
  const commands = () =>
    page.evaluate(() => performance.getEntriesByName("screen.navigate").length);
  const count = await commands();
  for (const point of [
    newButton,
    center(desk.current.scene, "activate:" + desk.current.scene.areas[0].id),
    center(desk.current.scene, "menu:agents"),
  ]) {
    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await page.mouse.move(10, 360);
    await page.mouse.up();
    await page.mouse.move(point.x, point.y);
    await page.mouse.wheel(0, 120);
  }
  await press("new");
  await waitForOptions(desk);
  assert.equal(await commands(), count);
  assert.deepEqual(desk.current.scene.grid, jumped);
  const moved = await drag("left", -14, 18);
  await press("chats");
  assert.notDeepEqual(center(desk.current.scene, "new"), newButton);
  assert.deepEqual(desk.current.scene.grid.pose, moved);
  await key("1");
  assert.deepEqual(center(desk.current.scene, "new"), newButton);
  await startChat(desk);
  assert.notDeepEqual(await page.screenshot(), before);
  await page.mouse.move(10, 320);
  await page.mouse.wheel(0, 360);
  await next("screen.navigate");
  const away = desk.current.scene.grid.pose;
  assert.ok(away[5] > jumped.pose[5]);
  await press("chats");
  assert.deepEqual(desk.current.scene.grid.pose, away);
  await key("Home");
  assert.equal(desk.current.scene.grid.pose, undefined);
  await key("p");
  assert.equal(desk.current.scene.grid.view, "plan");
  assert.ok(!desk.current.scene.controls.some((c) => c.action === "new"));
  await key("1");
  await page.setViewportSize({ width: 390, height: 800 });
  await next("screen.layout");
  assert.equal(desk.current.viewport.width, 390);
  assert.ok(desk.current.outputs.includes("camera"));
  assert.deepEqual(desk.current.scene.camera, camera);
  await press(
    desk.current.scene.controls.find((c) => c.action.startsWith("open:"))
      .action,
  );
  assert.ok(desk.current.selected);
  assert.deepEqual(desk.current.scene.camera, camera);
  const timings = await page.evaluate(() =>
    performance
      .getEntriesByType("measure")
      .map((m) => [m.name, Math.round(m.duration)]),
  );
  t.diagnostic(JSON.stringify(timings));
  assert.ok(timings.some(([name]) => name === "aos.first-frame"));
  assert.deepEqual(desk.failures, []);
});

test("chat starts alone under the list and keeps the composer usable at phone widths", {
  timeout: 90000,
}, async (t) => {
  const desk = await room(t, "", { chatFixture: true });
  const { page, press, next } = desk;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  const scene = () => desk.current.scene;
  assert.deepEqual(
    scene().areas.map((a) => a.owner),
    ["/apps/chat"],
  );
  assert.equal(scene().overlay.active, scene().areas[0].address);
  const builds = await page.evaluate(async () =>
    Object.keys(await (await fetch("/apps.json")).json()).sort(),
  );
  assert.deepEqual(builds, ["chat", "editor", "stages"]);
  const fit = async (width, height) => {
    await page.setViewportSize({ width, height });
    await next("screen.layout");
    const targets = scene().overlay.controls.filter((c) => c.action);
    for (const [i, c] of targets.entries()) {
      assert.ok(
        c.x >= 0 &&
          c.y >= 0 &&
          c.x + c.width <= width + 0.01 &&
          c.y + c.height <= height,
        c.action,
      );
      assert.ok(c.width >= 44 && c.height >= 44, c.action);
      for (const d of targets.slice(i + 1))
        assert.ok(
          c.x + c.width <= d.x + 0.01 ||
            d.x + d.width <= c.x + 0.01 ||
            c.y + c.height <= d.y ||
            d.y + d.height <= c.y,
          c.action + " overlaps " + d.action,
        );
    }
    const list = center(scene(), "menu:agents");
    assert.ok(list.x < width / 2 && list.y < 60);
  };
  await fit(1380, 855);
  assert.ok(!scene().overlay.parts.some((p) => p.finish === "dialog"));
  await fit(320, 640);
  const pose = scene().view;
  await press("menu:agents");
  const panel = scene().controls.find((c) => c.action === "");
  assert.ok(panel.x >= 0 && panel.x + panel.width <= 320);
  await page.mouse.click(160, 632);
  await next("screen.press");
  assert.equal(scene().overlay.menu, null);
  assert.deepEqual(scene().view, pose);
  await press("new");
  await waitForOptions(desk);
  assert.equal(scene().controls.filter((c) => c.action === "create").length, 1);
  assert.ok(!scene().overlay.controls.some((c) => c.owner === "/apps/chat"));
  for (const action of [
    "pick:provider",
    "pick:model",
    "effort:medium",
    "create",
  ])
    assert.ok(scene().controls.some((c) => c.action === action && !c.overlay));
  await press("create");
  const address = desk.current.selected.address;
  const field = shellEditor(desk);
  await field.fill("chat-fixture: markdown");
  for (const [width, height] of [
    [844, 390],
    [390, 800],
    [320, 640],
  ]) {
    await fit(width, height);
    assert.ok(field.bounds().width >= 160);
    assert.equal(await field.inputValue(), "chat-fixture: markdown");
  }
  await field.press("Enter");
  await next("screen.input");
  await waitForSelection(desk, "completed");
  await desk.refresh();
  assert.equal(desk.current.selected.address, address);
  assert.equal(desk.current.selected.turns, 1);
  assert.equal(await field.inputValue(), "");
  const { messages } = await desk.call(address, "chat.history");
  const [prompt, reply] = messages;
  assert.ok(
    Number.isSafeInteger(prompt.timestamp) &&
      reply.timestamp >= prompt.timestamp,
  );
  assert.match(reply.text, /\*\*42%\*\*/);
  const target = () => scene().controls.find((c) => c.action === "transcript");
  const tipPoint = (i) => {
    const { x, y, width, hover } = target();
    const row = hover[i];
    return { x: x + width / 2, y: y + row.top + row.height / 2 };
  };
  const sent = tipPoint(0);
  await page.mouse.click(sent.x, sent.y);
  await page.waitForFunction(
    () =>
      window.frame.scene.controls.find((c) => c.action === "transcript")
        ?.hover[0]?.inline,
  );
  await desk.refresh();
  assert.equal(scene().overlay.hint, undefined);
  await fit(960, 680);
  const received = tipPoint(1);
  await page.mouse.move(received.x, received.y);
  await page.waitForFunction(
    () =>
      window.frame.scene.controls.find((c) => c.action === "transcript")
        ?.hover[1]?.inline,
  );
  await desk.refresh();
  assert.equal(scene().overlay.hint, undefined);
  assert.ok(!("time" in target().hover[1]));
  await page.mouse.move(8, 340);
  await page.waitForFunction(() =>
    window.frame.scene.controls
      .find((c) => c.action === "transcript")
      ?.hover.every((r) => !r.inline),
  );
  await desk.refresh();
  assert.deepEqual(tipPoint(1), received);
  const top = target().y;
  await press("details");
  assert.ok(target().y > top);
  await press("details");
  assert.equal(target().y, top);
  await press("history");
  assert.equal(target(), undefined);
  await press("history");
  assert.ok(!("time" in target().hover[0]));
  const picker = page.waitForEvent("filechooser");
  // Playwright starts to listen in the background. The page answers only after
  // that, so a quick click cannot come first.
  await page.evaluate(() => {});
  const clip = center(scene(), "attach");
  await page.mouse.click(clip.x, clip.y);
  await (await picker).setFiles({
    name: "notes.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("one more task"),
  });
  await page.waitForFunction(() =>
    document
      .querySelector("textarea[data-ipp-native-text]")
      ?.value.includes("one more task"),
  );
  assert.equal(await field.inputValue(), "notes.md\none more task");
  assert.equal(desk.current.selected.turns, 1);
  await press("chats");
  assert.equal(desk.current.selected, null);
  assert.ok(center(scene(), "open:" + chatId(address)));
  assert.deepEqual(desk.failures, []);
});

async function voicePage(t, init, argument, chatFixture = false) {
  const server = await startAppServer(undefined, { voice: true, chatFixture });
  t.after(() => server.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 925, height: 600 },
  });
  await context.addInitScript(init, argument);
  const page = await context.newPage();
  await page.goto(server.url + "#world");
  await page.fill("input", server.code);
  await page.click("button[type=submit]");
  await phase(page, "idle");
  return page;
}

async function phase(page, name) {
  await page.waitForSelector(`canvas[data-voice="${name}"]`);
}

test("the tray microphone handles denied and cancelled microphone prompts without starting Codex", {
  timeout: 60000,
}, async (t) => {
  const page = await voicePage(t, () => {
    window.requests = 0;
    navigator.mediaDevices.getUserMedia = async () => {
      if (++window.requests === 1)
        throw new DOMException("Test permission denial", "NotAllowedError");
      return new Promise((resolve) => {
        window.allowMic = () => {
          const stream = new AudioContext().createMediaStreamDestination()
            .stream;
          window.track = stream.getAudioTracks()[0];
          resolve(stream);
        };
      });
    };
    document.addEventListener(
      "presented",
      (e) => {
        window.scene = e.detail.scene;
      },
      true,
    );
  });
  assert.equal(await page.evaluate(() => window.requests), 0);
  const target = center(
    await page.evaluate(() => window.scene),
    "voice:toggle",
  );
  await page.mouse.click(target.x, target.y);
  await phase(page, "denied");
  // Nobody listens yet, so nothing in the World says so.
  const moods = () => page.evaluate(() => window.scene.senses.assistant.moods);
  assert.equal(await moods(), null);
  await page.keyboard.press("Enter");
  await phase(page, "connecting");
  assert.deepEqual(await moods(), ["connecting"]);
  await page.keyboard.press("m");
  await page.keyboard.press("Escape");
  await phase(page, "idle");
  assert.equal(await moods(), null);
  await page.evaluate(() => window.allowMic());
  await page.waitForFunction(() => window.track.readyState === "ended");
  assert.equal(await page.evaluate(() => window.requests), 2);
});

test("provider failure reaches the browser by subscription and releases the microphone", {
  timeout: 90000,
}, async (t) => {
  const page = await voicePage(
    t,
    () => {
      window.voiceCalls = [];
      window.voicePhases = [];
      const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (data, ...args) {
        if (data.name?.startsWith("voice.")) window.voiceCalls.push(data.name);
        // A fast provider failure can arrive before the next IPP frame. Observe
        // the connection reply and terminal push directly, in delivery order.
        if (data.name === "voice.connected")
          this.addEventListener("message", ({ data: result }) => {
            if (result.type === "reply" && result.id === data.id)
              window.voicePhases.push(result.value.phase);
            if (result.type === "voice-ended")
              window.voicePhases.push(result.phase);
          });
        return post.call(this, data, ...args);
      };
      navigator.mediaDevices.getUserMedia = async () => {
        const stream = new AudioContext().createMediaStreamDestination().stream;
        window.track = stream.getAudioTracks()[0];
        return stream;
      };
      // Only the external peer is simulated. The signaling actor, local provider
      // process and authenticated reverse event route run through the real hosts.
      window.RTCPeerConnection = class {
        addTrack() {}
        createOffer() {
          return {
            sdp: "v=0\r\ns=browser-fixture-close\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n",
          };
        }
        setLocalDescription(offer) {
          this.localDescription = offer;
        }
        setRemoteDescription(answer) {
          if (!answer.sdp.includes("fixture-answer"))
            throw Error("Unexpected answer");
          this.connectionState = "connected";
          this.onconnectionstatechange();
        }
        close() {
          window.peerClosed = true;
        }
      };
    },
    undefined,
    true,
  );
  await page.keyboard.press("Enter");
  await phase(page, "failed");
  assert.deepEqual(await page.evaluate(() => window.voicePhases), [
    "listening",
    "failed",
  ]);
  assert.deepEqual(await page.evaluate(() => window.voiceCalls), [
    "voice.offer",
    "voice.connected",
  ]);
  assert.equal(await page.evaluate(() => window.track.readyState), "ended");
  assert.equal(await page.evaluate(() => window.peerClosed), true);
});

const speech = process.env.AOS_TEST_VOICE_WAV;
test("live Codex WebRTC voice drives both IPP levels, excludes other tabs and stops", {
  skip: !speech,
  timeout: 90000,
}, async (t) => {
  // Inject only the capture source. Signaling, provider, playback, level
  // measurement and IPP rendering all use the same path as the real page.
  const page = await voicePage(
    t,
    (wav) => {
      window.peaks = { you: 0, agent: 0 };
      navigator.mediaDevices.getUserMedia = async () => {
        const audio = new AudioContext();
        const source = audio.createBufferSource();
        source.buffer = await audio.decodeAudioData(
          Uint8Array.from(atob(wav), (c) => c.charCodeAt(0)).buffer,
        );
        const dest = audio.createMediaStreamDestination();
        source.connect(dest);
        window.speak = () => source.start();
        window.track = dest.stream.getAudioTracks()[0];
        return dest.stream;
      };
      const add = RTCPeerConnection.prototype.addTrack;
      RTCPeerConnection.prototype.addTrack = function (...args) {
        window.peer = this;
        return add.apply(this, args);
      };
      const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (data, ...args) {
        if (data.name === "screen.level") {
          const { who, level } = data.payload;
          window.peaks[who] = Math.max(window.peaks[who], level);
        }
        return post.call(this, data, ...args);
      };
    },
    (await readFile(speech)).toString("base64"),
  );
  const other = await page.context().newPage();
  await other.goto(page.url());
  await phase(other, "idle");
  await page.keyboard.press("Enter");
  await phase(page, "live");
  await page.evaluate(() => window.speak());
  await page.waitForFunction(() => window.peaks.you > 0.1);
  await page.waitForFunction(() => window.peaks.agent > 0.05);
  t.diagnostic(JSON.stringify(await page.evaluate(() => window.peaks)));
  await other.keyboard.press("Enter");
  await phase(other, "busy");
  await phase(page, "live");
  await page.keyboard.press("Escape");
  await phase(page, "idle");
  for (const tab of [page, other]) {
    assert.equal(
      await tab.evaluate(() => window.peer.connectionState),
      "closed",
    );
    assert.equal(await tab.evaluate(() => window.track.readyState), "ended");
  }
});

async function waitForSelection(desk, status) {
  const end = Date.now() + 25000;
  while (Date.now() < end) {
    await desk.refresh();
    if (
      desk.current.selected?.status === status &&
      (status !== "completed" ||
        // The line says what a message does, so the window shows the result.
        desk.current.scene.controls.some(
          (c) => c.editor && !c.editor.placeholder.startsWith("Next message"),
        ))
    )
      return;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  assert.fail(
    "Expected " + status + " but saw " + JSON.stringify(desk.current.selected),
  );
}

async function waitForOptions(desk) {
  await desk.page.waitForFunction(() =>
    window.frame.scene.controls.some((c) => c.action === "create"),
  );
  await desk.refresh();
}

async function startChat(desk, ...settings) {
  await desk.press("new");
  await waitForOptions(desk);
  for (const action of settings) {
    if (action.startsWith("model:")) await desk.press("pick:model");
    await desk.press(action);
    if (action.startsWith("provider:")) await waitForOptions(desk);
  }
  await desk.press("create");
  return desk.current.selected.address;
}

function chatId(address) {
  return address.split("/").at(-1);
}

test("chat discovers Codex models, uses per-model defaults and refreshes the cached account summary", {
  timeout: 60000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  const { page, call, press } = desk;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  const provider = "/server/codex";
  const options = await call(provider, "chat.options");
  assert.equal(options.status, "ready");
  assert.equal(options.version, "0.177.1");
  assert.equal(options.account, "d***@example.test");
  assert.equal(options.plan, "pro");
  assert.doesNotMatch(
    JSON.stringify(options),
    /demo@|private fixture|hidden-fixture/,
  );
  assert.ok(options.models.some((m) => m.id === "future-fixture"));
  assert.deepEqual(await call(provider, "chat.options"), options);
  assert.equal(
    (
      await call(provider, "chat.create", {
        model: "gpt-6.2-sol",
        effort: "persistent",
      })
    ).status,
    "invalid",
  );
  await press("menu:agents");
  await press("viewpoint:chat");
  await press("new");
  await waitForOptions(desk);
  const has = (action) =>
    desk.current.scene.controls.some((c) => c.action === action);
  assert.ok(has("effort:persistent"));
  await press("refresh");
  await waitForOptions(desk);
  assert.ok(
    (await call(provider, "chat.options")).fetchedAt > options.fetchedAt,
  );
  await press("pick:model");
  assert.ok(has("model:gpt-6.3-astra"));
  assert.ok(has("model:future-fixture"));
  assert.ok(!has("model:hidden-fixture"));
  await press("model:gpt-6.2-sol");
  assert.ok(!has("effort:persistent"));
  await press("create");
  assert.equal(desk.current.selected.model, "gpt-6.2-sol");
  assert.equal(desk.current.selected.effort, "low");

  const address = await startChat(
    desk,
    "model:gpt-6.3-astra",
    "effort:persistent",
  );
  const field = shellEditor(desk);
  await field.fill("chat-fixture: settings");
  await field.press("Enter");
  await waitForSelection(desk, "completed");
  const history = await call(address, "chat.history");
  assert.equal(
    history.messages[1].text,
    "Codex received gpt-6.3-astra / persistent",
  );
  assert.deepEqual(desk.failures, []);
});

test("chat offers the models of Antigravity and Muse and passes the choice on", {
  timeout: 120000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  const { press } = desk;
  await desk.page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  await press("menu:agents");
  await press("viewpoint:chat");
  const ask = async (address, answer) => {
    const field = shellEditor(desk);
    await field.fill("chat-fixture: settings");
    await field.press("Enter");
    await waitForSelection(desk, "completed");
    const history = await desk.call(address, "chat.history");
    assert.equal(history.messages[1].text, answer);
  };
  const models = {};
  for (const provider of ["agy", "muse"]) {
    const { status, listed, ...options } = await desk.call(
      "/server/" + provider,
      "chat.options",
    );
    assert.deepEqual([provider, status, listed], [provider, "ready", true]);
    models[provider] = options.models.map((m) => [
      m.id,
      m.efforts.join(" "),
      m.defaultEffort,
    ]);
  }
  assert.deepEqual(models, {
    agy: [
      ["default", "default", "default"],
      ["gemini-fixture", "low medium high", "high"],
      ["orchestrator-fixture", "default", "default"],
    ],
    muse: [
      ["default", "default", "default"],
      ["muse-fixture-2", "minimal low medium high xhigh max", "max"],
      ["muse-fixture-1", "low medium high", "high"],
      ["muse-unknown", "default", "default"],
    ],
  });
  await ask(
    await startChat(desk, "pick:provider", "provider:agy"),
    "Antigravity received its own model",
  );
  await ask(
    await startChat(
      desk,
      "pick:provider",
      "provider:agy",
      "model:gemini-fixture",
      "effort:low",
    ),
    "Antigravity received gemini-fixture-low",
  );
  await ask(
    await startChat(
      desk,
      "pick:provider",
      "provider:muse",
      "model:muse-fixture-2",
      "effort:minimal",
    ),
    "Muse received muse-fixture-2 / minimal",
  );
  assert.deepEqual(desk.failures, []);
});

test("chat keeps provider selection and retry available when discovery fails", {
  timeout: 45000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  const { page, press, worker } = desk;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  await press("menu:agents");
  await press("viewpoint:chat");
  // Drop only the first catalog response, then use the real factory for retry.
  await worker().evaluate(() => {
    const host = globalThis.testHost;
    const call = host.rpc.bind(host);
    host.rpc = async (entry, address, kind, ...rest) => {
      if (kind === "chat.options") {
        host.rpc = call;
        throw Error("Provider unavailable");
      }
      return call(entry, address, kind, ...rest);
    };
  });
  await press("new");
  await page.waitForFunction(() =>
    window.frame.scene.controls.some((c) => c.action === "refresh"),
  );
  await desk.refresh();
  const actions = desk.current.scene.controls.map((c) => c.action);
  assert.ok(actions.includes("pick:provider"));
  assert.ok(!actions.includes("create"));
  await press("refresh");
  await waitForOptions(desk);
  await press("create");
  assert.equal(desk.current.selected.model, "gpt-6.3-astra");
  assert.equal(desk.current.selected.effort, "medium");
  assert.deepEqual(desk.failures, []);
});

test("chat retains native context in the addressed child for every provider", {
  timeout: 120000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  await desk.page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  const { call } = desk;
  async function prompt(address, prompt) {
    const ack = await call(address, "chat.send", { prompt });
    assert.equal(ack.status, "accepted");
    for (let i = 0; i < 100; i++) {
      const result = await call(address, "chat.poll", { request: ack.request });
      if (result.status === "completed") return result.text;
      assert.ok(
        ["accepted", "running", "streaming"].includes(result.status),
        result.status,
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail("Missing chat completion for " + address);
  }
  for (const provider of ["codex", "claude", "agy", "muse"]) {
    const address = await startChat(
      desk,
      "pick:provider",
      "provider:" + provider,
    );
    assert.match(address, new RegExp("^/server/" + provider + "/[a-f0-9]+$"));
    const secret = chatId(address);
    assert.equal(
      await prompt(address, "session-fixture: remember " + secret),
      "saved",
    );
    assert.equal(await prompt(address, "session-fixture: recall"), secret);
    assert.equal((await call(address, "chat.history")).messages.length, 4);
    const input = "chat-fixture: skills $aos-build-actor";
    const text = await prompt(address, input);
    assert.deepEqual(JSON.parse(text.split(" received ")[1]), {
      names: ["aos-build-actor", "aos-build-application"],
      starter: "@demo/tally",
    });
    const history = (await call(address, "chat.history")).messages;
    assert.ok(JSON.stringify(history).includes(input));
    assert.ok(!JSON.stringify(history).includes("## Locate the operation"));
  }
  assert.deepEqual(desk.failures, []);
});

test("chat creates independent provider sessions and keeps drafts, transcripts and camera separate", {
  timeout: 210000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  const { page, call, worker } = desk;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  assert.equal(desk.current.scene.areas[0].owner, "/apps/chat");
  assert.equal(desk.current.selected, null);
  const field = shellEditor(desk);
  await desk.press("menu:agents");
  await desk.press("viewpoint:chat");
  const view = desk.current.scene.view;
  const first = await startChat(desk, "model:gpt-6-astra", "effort:medium");
  assert.match(first, /^\/server\/codex\/[0-9a-f]{16}$/);
  assert.equal(desk.current.selected.effort, "medium");
  assert.equal(desk.current.selected.model, "gpt-6-astra");
  const open = (address) => desk.press("open:" + chatId(address));
  // Observe the actual updates entering the pinned IPP application, without
  // publishing transcripts via its state or the production Shell.
  await worker().evaluate(() => {
    const host = globalThis.testHost;
    const call = host.rpc.bind(host);
    globalThis.replies = [];
    host.rpc = async (entry, address, kind, ...rest) => {
      const result = await call(entry, address, kind, ...rest);
      if (kind === "chat.poll") globalThis.replies.push({ polled: true });
      if (kind === "app.event") {
        const { path, data } = rest[0];
        globalThis.replies.push({ ...data.reply, address: "/server/" + path });
      }
      return result;
    };
  });
  const waitForStatus = (status) => waitForSelection(desk, status);
  async function send(text, click = false) {
    await field.fill(text);
    if (click) {
      const { x, y } = center(desk.current.scene, "send");
      await page.mouse.click(x, y);
    } else await field.press("Enter");
    await desk.next("screen.input");
    // The next message can be written at once.
    assert.ok(desk.current.scene.controls.some((c) => c.editor?.attach));
    assert.equal(field.bounds().editor.disabled ?? false, false);
    await field.inputValue();
    await field.wait("");
  }
  await field.fill("Keep this draft");
  assert.deepEqual(
    await page
      .locator("textarea")
      .evaluateAll((fields) =>
        fields.map((f) => [
          f.dataset.ippNativeText,
          getComputedStyle(f).opacity,
          getComputedStyle(f).pointerEvents,
        ]),
      ),
    [["true", "0", "none"]],
  );
  assert.ok(
    !JSON.stringify(desk.current.scene.overlay).includes("Keep this draft"),
  );
  await field.press("Shift+Enter");
  await field.press("f");
  await field.wait("Keep this draft\nf");
  await field.press("ArrowLeft");
  const second = await startChat(desk, "model:gpt-6.1-sol", "effort:high");
  assert.notEqual(first, second);
  assert.equal(await field.inputValue(), "");
  await desk.press("chats");
  await open(first);
  assert.equal(await field.inputValue(), "Keep this draft\nf");
  assert.deepEqual(desk.current.scene.view, view);
  await send("chat-fixture: stream a reply");
  await waitForStatus("streaming");
  await desk.press("chats");
  await open(second);
  await send("chat-fixture: settings", true);
  await waitForStatus("completed");
  assert.equal(desk.current.selected.address, second);
  const history = (address) => call(address, "chat.history");
  assert.equal(
    (await history(second)).messages[1].text,
    "Codex received gpt-6.1-sol / high",
  );
  await desk.press("chats");
  await open(first);
  await waitForStatus("completed");
  const updates = await worker().evaluate(() => globalThis.replies);
  assert.ok(!updates.some((r) => r.polled));
  const codex = updates.filter((r) => r.address === first);
  assert.ok(codex.some((r) => r.status === "accepted"));
  assert.ok(codex.some((r) => r.text === "Draft reply"));
  assert.equal(
    (await history(first)).messages[1].text,
    "Codex received chat-fixture: stream a reply",
  );
  assert.deepEqual(desk.current.scene.view, view);
  assert.equal(desk.current.selected.turns, 1);
  assert.equal(
    (await call(first, "chat.poll", { request: "unrelated" })).status,
    "unknown",
  );
  assert.equal(
    (
      await call("/server/codex", "chat.create", {
        model: "other",
        effort: "high",
      })
    ).status,
    "invalid",
  );
  assert.equal(
    (
      await call("/server/codex", "chat.create", {
        model: "gpt-6-astra",
        effort: "other",
      })
    ).status,
    "invalid",
  );
  await send("chat-fixture: settings");
  await waitForStatus("completed");
  assert.equal(
    (await history(first)).messages[3].text,
    "Codex received gpt-6-astra / medium",
  );
  assert.equal(desk.current.selected.turns, 2);
  assert.equal((await history(second)).messages.length, 2);
  // The floor tells the same: white while it works, then green or red.
  const floor = (state) =>
    page.waitForFunction(
      (state) =>
        window.frame.scene.areas.find((a) => a.owner === "/apps/chat").state ===
        state,
      state,
    );
  await floor("done");
  await page.evaluate(() => {
    window.floorStates = [];
    document.addEventListener(
      "presented",
      ({ detail }) => {
        const { state } = detail.scene.areas[0];
        if (window.floorStates.at(-1) !== state) window.floorStates.push(state);
      },
      true,
    );
  });
  await send("fail-session");
  await waitForStatus("failed");
  await floor("error");
  assert.deepEqual((await page.evaluate(() => window.floorStates)).slice(-2), [
    "busy",
    "error",
  ]);
  const failure = (await history(first)).messages.at(-1);
  assert.ok(Number.isSafeInteger(failure.timestamp));
  assert.deepEqual(failure, { status: "failed", timestamp: failure.timestamp });

  const claude = await startChat(
    desk,
    "pick:provider",
    "provider:claude",
    "effort:low",
  );
  await send("chat-fixture: settings", true);
  await waitForStatus("completed");
  assert.equal(
    (await history(claude)).messages[1].text,
    "Claude received claude-opus-5-5 / low",
  );
  await desk.press("chats");
  await desk.press("remove:" + chatId(second));
  await desk.press("cancel");
  assert.equal((await history(second)).messages.length, 2);
  await desk.press("remove:" + chatId(second));
  await desk.press("delete:" + chatId(second));
  assert.equal((await call("/server/session", "chat.list")).chats.length, 2);
  await assert.rejects(history(second));
  const agy = await startChat(desk, "pick:provider", "provider:agy");
  assert.equal(desk.current.selected.model, "default");
  await send("chat-fixture: new turn");
  await waitForStatus("completed");
  assert.equal(
    (await history(agy)).messages[1].text,
    "Antigravity received chat-fixture: new turn",
  );
  await desk.press("chats");
  await open(claude);
  assert.equal(desk.current.selected.turns, 1);
  await desk.key("ArrowRight");
  assert.notDeepEqual(desk.current.scene.view, view);
  const area = await call("/world", "world.allocate", { width: 4, depth: 4 });
  await call("/world/shell", "shell.activate", { instance: area.address });
  await desk.key("Home");
  assert.equal(await field.isVisible(), false);
  await desk.press("menu:agents");
  await desk.press("agent:" + chatId(claude));
  assert.equal(
    field.bounds().editor.placeholder,
    "Message chat-fixture: settings",
  );
  await desk.key("c");
  assert.equal(await field.isVisible(), false);
  await desk.key("c");
  assert.equal(desk.current.selected.address, claude);
  assert.equal(desk.current.selected.turns, 1);
  assert.deepEqual(desk.failures, []);
});

test("Chat subscribes once, streams beyond a frame and resumes from its last cursor", {
  timeout: 100000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  await desk.login();
  await desk.page.emulateMedia({ reducedMotion: "reduce" });
  await desk.worker().evaluate(() => {
    const host = globalThis.testHost;
    const call = host.rpc.bind(host);
    globalThis.observed = {
      events: [],
      subscriptions: [],
      polls: 0,
      permissionReads: 0,
    };
    const execute = host.execute.bind(host);
    host.execute = (entry, operation) => {
      if (
        entry.actor.address === "/apps/chat" &&
        operation.op === "auth" &&
        operation.args.action === "shell.attention"
      )
        globalThis.observed.permissionReads++;
      return execute(entry, operation);
    };
    host.rpc = async (entry, address, kind, ...args) => {
      const result = await call(entry, address, kind, ...args);
      if (kind === "chat.poll") globalThis.observed.polls++;
      if (kind === "chat.subscribe")
        globalThis.observed.subscriptions.push({
          after: args[0].after,
          status: result.status,
        });
      if (kind === "app.event") globalThis.observed.events.push(args[0].data);
      return result;
    };
  });
  const address = await startChat(desk);
  const observe = () => desk.worker().evaluate(() => globalThis.observed);
  const field = shellEditor(desk);
  await field.fill("chat-fixture: long stream");
  await field.press("Enter");
  await desk.next("screen.input");
  // The recorded events below show that it streamed. A busy machine can miss
  // that moment on screen.
  await waitForSelection(desk, "completed");
  const live = await observe();
  assert.equal(live.polls, 0);
  assert.equal(live.permissionReads, 0);
  assert.equal(live.subscriptions.length, 1);
  let text = "";
  let streamed = false;
  for (const { reply, append } of live.events) {
    text = (append ? text : "") + (reply.text ?? "");
    if (reply.status === "streaming" && text.includes("beyond the old preview"))
      streamed = true;
  }
  assert.ok(streamed);
  assert.equal(
    text,
    "Codex received ".padEnd(7999, "x") +
      "💡" +
      "\nstreaming beyond the old preview".repeat(75) +
      "\nLast line.",
  );
  const cursor = live.events.at(-1).cursor;
  await desk.press("chats");
  await desk.worker().evaluate(async (address) => {
    const host = globalThis.testHost;
    const chat = host.entries.get("/apps/chat");
    await host.rpc(chat, "/local/services", "app.call", {
      path: address.slice(8),
      action: "chat.unsubscribe",
      data: {},
    });
  }, address);
  const ack = await desk.call(address, "chat.send", {
    prompt: "chat-fixture: resumed from cursor",
  });
  assert.equal(ack.status, "accepted");
  await desk.press("open:" + chatId(address));
  const until = Date.now() + 15000;
  while (Date.now() < until) {
    await desk.refresh();
    if (
      desk.current.selected?.turns === 2 &&
      desk.current.selected.status === "completed"
    )
      break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const resumed = await observe();
  assert.equal(resumed.polls, 0);
  assert.deepEqual(resumed.subscriptions[1], {
    after: cursor,
    status: "resumed",
  });
  assert.equal(desk.current.selected.turns, 2);
  assert.equal(desk.current.selected.status, "completed");
  assert.equal(resumed.events.filter((e) => e.user).length, 2);
  assert.equal(
    new Set(resumed.events.map((e) => e.cursor)).size,
    resumed.events.length,
  );
  assert.deepEqual(desk.failures, []);
});

const serverAccess = (desk, operation = "read", args = {}) =>
  desk.call("/local/_auth", "auth.access." + operation, {
    host: "/server",
    args,
  });

/** Another client of the login of `desk`, with a link of its own to `server`. */
async function clientWithoutScreen(desk, server) {
  const page = await desk.page.context().newPage();
  await page.goto(new URL("/connection.mjs", server.url).href);
  await page.evaluate(async () => {
    const { BrowserHost } = await import("/runtime/browser/host.mjs");
    const host = await BrowserHost.create({
      namespace: "/local",
      wasmModule: "/aos_browser.js",
    });
    const url = new URL("/aos", location.href.replace("http", "ws"));
    url.search = `?controller=${host.driver.actor.id}&auth=${host.auth.actor.id}`;
    await host.connect(url.href, "/server");
    globalThis.host = host;
  });
  return {
    call: (to, type, payload = {}) =>
      page.evaluate(
        ([to, type, payload]) => globalThis.host.call(to, type, payload),
        [to, type, payload],
      ),
  };
}
async function fixtureTurn(desk, address, prompt) {
  const ack = await desk.call(address, "chat.send", {
    prompt: "chat-fixture: " + prompt,
  });
  // An operator decision can already be in the model's hands.
  if (ack.status === "queued") {
    const { chat } = await conversation(desk, address).until(
      ({ queue }) => !queue.some((entry) => entry.id === ack.id),
      "The queued fixture prompt reached the model",
    );
    ack.request = chat.request;
  } else assert.equal(ack.status, "accepted");
  for (let n = 0; n < 180; n++) {
    let reply = await desk.call(address, "chat.poll", {
      request: ack.request,
    });
    // A provider can finish without public text after dispatch. A reply
    // received while idle starts an independent turn with the original ID.
    if (
      reply.status === "unknown" ||
      (reply.status === "completed" && !reply.text)
    ) {
      const { messages } = await desk.call(address, "chat.history");
      let origin = ack.request;
      for (let i = 0; i + 1 < messages.length; i++) {
        if (messages[i].inbox?.origin === origin) {
          reply = messages.slice(i + 1).find((m) => m.status) ?? reply;
          origin = reply.request;
        }
      }
      if (
        reply.status === "unknown" ||
        (reply.status === "completed" && !reply.text)
      ) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
    }
    if (reply.status === "completed") {
      let { text, next: offset } = reply;
      // A long answer comes in several parts.
      while (offset) {
        const part = await desk.call(address, "chat.poll", {
          request: reply.request ?? ack.request,
          offset,
        });
        text += part.text;
        offset = part.next;
      }
      return JSON.parse(text.slice("Codex received ".length));
    }
    assert.ok(
      ["running", "accepted", "streaming"].includes(reply.status),
      JSON.stringify(reply),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail("Chat fixture timed out");
}

// Each answer must identify the bytes in the selected checkout. A symbol
// name alone could be guessed without a working project grant.
async function rustSample(project, path, symbol) {
  const file = await readFile(project === "aos" ? path : join(ipp, path));
  const lines = file.toString("utf8").split("\n");
  const index = lines.findIndex((line) => line.includes("fn " + symbol + "("));
  assert.ok(index >= 0);
  return {
    project,
    symbol,
    revision: createHash("sha256").update(file).digest("hex"),
    query: {
      op: "inspect",
      path,
      line: index + 1,
      column: lines[index].indexOf(symbol) + 1,
    },
  };
}

const rustSamples = () =>
  Promise.all([
    rustSample("aos", "crates/aos-native/src/app.rs", "start_runtime"),
    rustSample(
      "ipp",
      "crates/ipp-core/src/world/systems/surface/cache_policy.rs",
      "initial_band",
    ),
  ]);

test("Chat project readers are independent, scoped to one conversation and revocable", {
  timeout: 180000,
  skip: process.platform !== "linux",
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true, development: true });
  await desk.page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  const first = await startChat(desk);
  const other = await startChat(desk);
  const actor = "/local/development";
  const send = (address, project, payload) =>
    fixtureTurn(
      desk,
      address,
      `send ${actor} development.${project} ${JSON.stringify(payload)}`,
    );
  const info = { op: "info" };
  const query = (tool, args) =>
    fixtureTurn(desk, first, "query " + JSON.stringify([tool, args]));
  const found = await query("aos_find", {
    host: "/local",
    scope: "actors",
    accepts: "development.aos",
  });
  assert.ok(found.matches.some((r) => r.actor.address === actor));
  for (const {
    project,
    symbol,
    query: inspect,
    revision,
  } of await rustSamples()) {
    const action = "development." + project;
    const role = project + "-reader";
    const detail = await query("aos_describe", { address: actor, action });
    assert.deepEqual(detail.allowedActions, []);
    assert.deepEqual(
      detail.requestableRoles.map((r) => r.name),
      [role],
    );
    assert.equal((await send(first, project, info)).denied, true);
    const { id } = await fixtureTurn(desk, first, "request role " + role);
    await operatorChange(desk, "/server", { op: "approve", id });
    await accessTurn(desk, first, id, "approved");
    const ungranted = project === "aos" ? "ipp" : "aos";
    assert.equal((await send(first, ungranted, info)).denied, true);
    assert.equal((await send(other, project, info)).denied, true);
    const version = await send(first, project, info);
    assert.equal(version.type, "development.result");
    assert.equal(version.project, project);
    assert.equal(
      version.checkoutRevision,
      execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: project === "aos" ? process.cwd() : ipp,
        encoding: "utf8",
      }).trim(),
    );
    assert.match(version.servedRevision, /^[0-9a-f]{40,64}$/);
    const search = await send(first, project, {
      op: "search",
      query: "fn " + symbol + "(",
      path: inspect.path,
    });
    assert.ok(search.matches.some((m) => m.line === inspect.line));
    const result = await send(first, project, inspect);
    assert.equal(result.name, symbol);
    assert.equal(result.revision, revision);
    assert.ok(result.source.includes("fn " + symbol + "("));
    assert.ok(!result.selection);
    const grant = (await serverAccess(desk)).issued.find(
      (g) => g.request === id,
    );
    await operatorChange(desk, "/server", {
      op: "revoke-issued",
      issued: grant.id,
    });
    await accessTurn(desk, first, id, "revoked");
    assert.equal((await send(first, project, info)).denied, true);
  }
  assert.deepEqual(desk.failures, []);
});

// Deliberately opt in. This uses the operator's signed-in CLI and sends
// two Rust declarations to Codex through the real browser Chat protocol.
test("live Codex reads both Rust projects after approvals without another prompt", {
  timeout: 360000,
  skip: process.env.AOS_LIVE_DEVELOPMENT !== "1",
}, async (t) => {
  const desk = await room(t, "#chat", { development: true });
  await desk.page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  const address = await startChat(desk);
  assert.match(address, /^\/server\/codex\//);
  const samples = await rustSamples();
  const prompt = [
    "Read-only integration check. Use the AOS development actor to inspect two Rust declarations.",
    "Request both aos-reader and ipp-reader now before pausing. End this first turn with WAITING. Wait for authorization notifications, then check live access and continue automatically.",
    ...samples.map(
      ({ project, query }) =>
        "Use development." + project + " with " + JSON.stringify(query) + ".",
    ),
    "After both replies, answer with CHECKED and the two symbol names and full file revision hashes copied from the results. No other operations.",
  ].join(" ");
  // Observe the app's own subscription. A completed answer can arrive as
  // a final delta. There can be several agent turns after one user prompt.
  await desk.worker().evaluate(() => {
    const host = globalThis.testHost;
    const rpc = host.rpc.bind(host);
    const first = Promise.withResolvers();
    const inspected = Promise.withResolvers();
    globalThis.replies = { first: first.promise, inspected: inspected.promise };
    let text = "";
    host.rpc = async (entry, address, kind, ...args) => {
      const result = await rpc(entry, address, kind, ...args);
      const data = kind === "app.event" && args[0].data;
      if (data?.reply) {
        text = (data.append ? text : "") + (data.reply.text ?? "");
        const { status } = data.reply;
        if (status === "completed") {
          first.resolve(text);
          if (text.includes("CHECKED")) inspected.resolve(text);
        } else if (["failed", "stopped", "conflict"].includes(status)) {
          first.resolve(status);
          inspected.resolve(status);
        }
      }
      return result;
    };
  });
  const reply = (phase) =>
    desk.worker().evaluate(async (phase) => {
      let timer;
      try {
        return await Promise.race([
          globalThis.replies[phase],
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(Error("Timed out waiting for Codex " + phase)),
              phase === "first" ? 90000 : 210000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }, phase);
  const field = shellEditor(desk);
  await field.fill(prompt);
  await field.press("Enter");
  assert.match(await reply("first"), /WAITING/);
  const requests = (await serverAccess(desk)).pending;
  assert.deepEqual(requests.map((r) => r.role.name).sort(), [
    "aos-reader",
    "ipp-reader",
  ]);
  for (const r of requests) {
    assert.equal(r.subject.address, address);
    assert.equal(r.target, "/server/development");
    assert.deepEqual(r.role.actions, [
      "development." + r.role.name.split("-")[0],
    ]);
    assert.ok(!r.sharing);
  }
  const chat = conversation(desk, address);
  const before = await chat.history();
  assert.equal(before.messages.length, 2);

  t.diagnostic("Codex requested both readers and finished its first turn.");
  for (const { id } of requests)
    await operatorChange(desk, "/server", { op: "approve", id });
  const answer = await reply("inspected");
  for (const sample of samples) {
    assert.ok(answer.includes(sample.symbol), sample.symbol);
    assert.ok(
      answer.includes(sample.revision),
      sample.project + " file revision",
    );
    t.diagnostic(
      `${sample.project} ${sample.symbol} revision ${sample.revision} verified`,
    );
  }
  const { messages } = await chat.history();
  assert.deepEqual(
    messages.filter((m) => m.prompt && !m.inbox).map((m) => m.prompt),
    [prompt],
  );
  assert.deepEqual(desk.failures, []);
});

test("Chat searches a single scope and wakes on a deadline after dispatch", {
  timeout: 120000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  await desk.login();
  const address = await startChat(desk);
  const query = (tool, args, denied = false) =>
    fixtureTurn(desk, address, "query " + JSON.stringify([tool, args, denied]));
  const find = (scope, args, denied) =>
    query("aos_find", { host: "/local", scope, ...args }, denied);
  assert.deepEqual(
    (await find("actors", { prefix: "/local/development" })).matches,
    [],
  );
  const {
    matches: [stage],
  } = await find("actors", { text: "3D diagram", limit: 1 });
  assert.equal(stage.action, "stage.open");
  assert.match(stage.example.elements[0].graph, /flowchart/);
  const detail = await query("aos_describe", {
    address: stage.actor.address,
    actorId: stage.actor.id,
    action: stage.action,
  });
  assert.equal(detail.definition.schema.examples[0].title, "Pipeline");
  assert.deepEqual(detail.allowedActions, []);
  assert.ok(detail.requestableRoles.some((r) => r.name === "stage-presenter"));
  const catalog = await find("packages", { prefix: "@ipp/area" });
  assert.ok(
    catalog.matches.some(
      (p) => p.name === "@ipp" && p.import === "@ipp/area" && p.version,
    ),
  );
  assert.ok(
    (await find("packages", { text: "@ipp/graph" })).matches.some(
      (p) => p.import === "@ipp/graph",
    ),
  );
  assert.deepEqual((await find("actors", { text: "SysDiagram" })).matches, []);
  assert.match(
    (await find("screen", { text: "SysDiagram" }, true)).error,
    /denied|permission/i,
  );
  assert.match(
    (await find("actors", { host: "/browser" }, true)).error,
    /inaccessible/,
  );
  const receipt = await fixtureTurn(desk, address, "reminder");
  assert.equal(receipt.enqueued, true);
  const chat = conversation(desk, address);
  const { messages } = await chat.until(
    ({ messages }) =>
      messages.some((m) => m.text === "Late reply for " + receipt.messageId),
    "late reply",
  );
  assert.equal(
    messages.filter((m) => m.prompt === "Actor · reply.timeout").length,
    1,
  );
  assert.equal(
    messages.filter((m) => m.text === "No reply yet for " + receipt.messageId)
      .length,
    1,
  );
  assert.equal(
    messages.filter((m) => m.text === "Late reply for " + receipt.messageId)
      .length,
    1,
  );
  assert.deepEqual(await fixtureTurn(desk, address, "urgent"), {
    interrupted: true,
  });
});

// Only the fixture can report its new turn and its live status check.
async function accessTurn(desk, address, id, status) {
  const match = (row) =>
    row.inbox?.events?.some(
      (event) =>
        event.message.type === "auth.access.decision" &&
        event.message.payload.id === id &&
        event.message.payload.status === status,
    );
  const { messages } = await conversation(desk, address).until(
    ({ messages }) =>
      messages[messages.findIndex(match) + 1]?.status === "completed" &&
      messages.some(match),
    "The access decision reached the requesting model",
  );
  assert.equal(messages.filter(match).length, 1);
  const i = messages.findIndex(match);
  const payload = messages[i].inbox.events.find(
    (event) => event.message.payload.id === id,
  ).message.payload;
  const checks = JSON.parse(
    messages[i + 1].text.slice("Codex received ".length),
  );
  assert.deepEqual(
    checks.find((row) => row.id === id),
    { ...payload, current: status },
  );
  return messages[i];
}

test("access decisions wake only the requester and wait behind active Chat work", {
  timeout: 120000,
}, async (t) => {
  const desk = await room(t, "#world", { chatFixture: true });
  await desk.page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  const chat = await newChat(desk);
  const other = await newChat(desk);
  const address = "/server/codex/" + (await chat.history()).chat.id;
  const request = () =>
    fixtureTurn(desk, address, "request role screen-reader");
  const change = (op, args) => operatorChange(desk, "/server", { op, ...args });
  const first = await request();
  const origin = (await chat.history()).chat.request;
  await change("deny", { id: first.id });
  const denied = await accessTurn(desk, address, first.id, "denied");
  assert.equal(denied.inbox.events[0].correlation, origin);
  assert.equal(denied.prompt, "Access · screen-reader denied");
  const second = await request();
  assert.equal((await request()).id, second.id);
  const active = await chat.hold();
  await change("approve", { id: second.id });
  const waiting = await chat.until(
    ({ queue }) => queue.length === 1,
    "One approval waits",
  );
  assert.equal(waiting.chat.request, active);
  assert.equal(waiting.queue[0].text, "Access · screen-reader approved");
  await chat.stop();
  const stopped = await chat.status("stopped");
  assert.equal(stopped.queue[0].held, "stopped");
  await chat.ask("chat.queue.resume");
  await accessTurn(desk, address, second.id, "approved");
  const { assignments } = await serverAccess(desk);
  await change("revoke", { binding: assignments[0].id });
  await accessTurn(desk, address, second.id, "revoked");

  // A separate assignment makes the pending request obsolete. Its outcome
  // is expired even though the actor now has the permission.
  const third = await request();
  const { pending } = await serverAccess(desk);
  const review = pending.find((r) => r.id === third.id);
  await change("assign", { subject: review.subject.id, role: review.role.id });
  await accessTurn(desk, address, third.id, "expired");
  const turns = (await chat.history()).messages.filter(
    (row) => row.inbox?.decision,
  );
  assert.equal(turns.length, 4);
  assert.equal((await other.history()).messages.length, 0);
  assert.deepEqual(desk.failures, []);
});

test("Chat edits a package in a private draft and publishes only a checked revision", {
  timeout: 180000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  await desk.page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  const first = await startChat(desk);
  const second = await startChat(desk);
  const send = (address, type, payload) =>
    fixtureTurn(
      desk,
      address,
      `send /local/typescript ${type} ${JSON.stringify(payload)}`,
    );
  const edit = (payload, address = first) =>
    send(address, "typescript.draft", payload);
  const publish = (payload) => send(first, "typescript.publish", payload);
  const approve = async (address, role) =>
    operatorChange(desk, "/server", {
      op: "approve",
      id: (await fixtureTurn(desk, address, "request role " + role)).id,
    });

  // A package that comes with AOS can be read and not changed.
  const graph = JSON.parse(
    await readFile("packages/ipp-graph/package.json", "utf8"),
  );
  const bundled = {
    op: "open",
    name: graph.name,
    version: graph.version,
    nextVersion: "99.0.0",
  };
  assert.equal((await edit(bundled)).denied, true);
  await approve(first, "typescript-editor");
  const fixed = await edit(bundled);
  assert.match(fixed.readOnly, /@ipp\/graph comes with AOS/);
  const find = "export const example = 1;";
  const { text } = await edit({
    op: "read",
    draft: fixed.draft,
    module: "./index.ts",
  });
  assert.match(text, /GraphVolume/);
  const refused = await edit({
    op: "edit",
    draft: fixed.draft,
    revision: 0,
    changes: [{ module: "./index.ts", find: text, replace: find }],
  });
  assert.equal(refused.type, "error", JSON.stringify(refused));
  await edit({ op: "close", draft: fixed.draft, revision: 0 });

  await approve(first, "registry-publisher");
  assert.equal(
    (await fixtureTurn(desk, first, "publish")).published,
    "@chat-fixture@1.0.0",
  );
  const name = "@chat-fixture";
  const version = "1.0.0";
  const nextVersion = "1.0.1";
  const open = { op: "open", name, version, nextVersion };
  const started = await edit(open);
  assert.equal(started.readOnly, undefined);
  assert.equal(started.type, "typescript.result", JSON.stringify(started));
  assert.ok(started.modules.includes("./index.ts"));
  const { draft } = started;
  const read = { op: "read", draft, module: "./index.ts" };
  const source = await edit(read);
  assert.equal(source.revision, 0);
  assert.ok(source.text.includes(find));
  const change = {
    op: "edit",
    draft,
    revision: 0,
    changes: [
      {
        module: read.module,
        find,
        replace: find + "\nexport const revisionTest = 42;",
      },
    ],
  };
  const edited = await edit(change);
  assert.equal(edited.revision, 1, JSON.stringify(edited));
  assert.equal((await edit(change)).type, "error");
  assert.match((await edit(read)).text, /revisionTest = 42/);

  await approve(second, "typescript-editor");
  assert.equal((await edit(read, second)).type, "error");
  const theirs = await edit(open, second);
  assert.notEqual(theirs.draft, draft);
  assert.equal(
    (await edit({ ...read, draft: theirs.draft }, second)).text,
    source.text,
  );

  const current = { draft, revision: 1 };
  assert.equal((await publish(current)).denied, true);
  await approve(first, "typescript-publisher");
  assert.equal((await publish(current)).type, "error");
  let checked;
  // Each check waits up to six seconds for compilation of retained consumers.
  for (let n = 0; n < 12; n++) {
    checked = await edit({ op: "check", ...current });
    if (checked.status !== "checking") break;
  }
  assert.equal(checked.status, "checked", JSON.stringify(checked));
  assert.equal((await publish({ ...current, revision: 0 })).type, "error");
  const published = await publish(current);
  assert.equal(
    published.package,
    name + "@" + nextVersion,
    JSON.stringify(published),
  );
  assert.equal((await publish(current)).type, "error");
  assert.equal((await edit(open)).type, "error");
  const copy = async (base) => {
    const { draft } = await edit({
      ...open,
      version: base,
      nextVersion: "1.0.2",
    });
    const result = await edit({ ...read, draft });
    await edit({ op: "close", draft, revision: 0 });
    return result.text;
  };
  assert.equal(await copy(version), source.text);
  assert.match(await copy(nextVersion), /revisionTest = 42/);
  assert.deepEqual(desk.failures, []);
});

test("Chat publishes a package that is kept in git as a commit with its note", {
  timeout: 180000,
}, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "aos-chat-git-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  let server;
  t.after(async () => server?.close());
  const start = async (code) => {
    server = await startAppServer(undefined, {
      state,
      code,
      chatFixture: true,
    });
    const desk = await room(t, "#chat", { server });
    await desk.page.emulateMedia({ reducedMotion: "reduce" });
    await desk.login();
    const chat = await startChat(desk);
    return {
      desk,
      turn: (text) => fixtureTurn(desk, chat, text),
      approve: async (role) =>
        operatorChange(desk, "/server", {
          op: "approve",
          id: (await fixtureTurn(desk, chat, "request role " + role)).id,
        }),
    };
  };
  const first = await start();
  await first.approve("registry-publisher");
  const name = "@chat-fixture";
  assert.equal((await first.turn("publish")).published, name + "@1.0.0");

  // The operator links the package while the server is stopped.
  const { code } = server;
  const packages = (...args) =>
    execFileSync("work/ipp-app/native/aos-native", ["packages", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  const link = [
    ...["link", "--state", state, "--repository", "apps"],
    ...["--author-name", "Test", "--author-email", "test@example.invalid"],
    ...["--package", name + "=fixture"],
  ];
  assert.throws(() => packages(...link), /Cannot exclusively open/);
  await server.close();
  packages(...link);
  assert.throws(
    () => packages(...link.slice(0, -1), "@ipp=ipp"),
    /@ipp comes with AOS/,
  );

  const { desk, turn, approve } = await start(code);
  await approve("typescript-editor");
  await approve("typescript-publisher");
  const send = (type, payload) =>
    turn(`send /local/typescript ${type} ${JSON.stringify(payload)}`);
  const { draft } = await send("typescript.draft", {
    op: "open",
    name,
    version: "1.0.0",
    nextVersion: "1.1.0",
  });
  const find = "export const example = 1;";
  const replace = "export const example = 2;";
  await send("typescript.draft", {
    op: "edit",
    draft,
    revision: 0,
    changes: [{ module: "./index.ts", find, replace }],
  });
  const current = { draft, revision: 1 };
  let checked;
  for (let n = 0; n < 12; n++) {
    checked = await send("typescript.draft", { op: "check", ...current });
    if (checked.status !== "checking") break;
  }
  assert.equal(checked.status, "checked", JSON.stringify(checked));
  const published = await send("typescript.publish", {
    ...current,
    note: "Count to two.",
  });
  assert.equal(published.package, name + "@1.1.0", JSON.stringify(published));

  const git = (...args) =>
    execFileSync(
      "git",
      ["-C", join(state, "packages/repositories/apps.git"), ...args],
      { encoding: "utf8" },
    ).trim();
  assert.equal(
    git("log", "--format=%an: %B", "main"),
    `Test: Publish ${name} 1.1.0\n\nCount to two.\n\nTest: Add ${name} 1.0.0`,
  );
  assert.ok(git("show", `${name}@1.1.0:fixture/index.ts`).includes(replace));
  assert.ok(git("show", `${name}@1.0.0:fixture/index.ts`).includes(find));
  assert.deepEqual(desk.failures, []);
});

test("registry launches a bare browser actor that asks for its own world", {
  timeout: 150000,
}, async (t) => {
  const other = await room(t, "#chat", { chatFixture: true });
  await other.page.emulateMedia({ reducedMotion: "reduce" });
  await other.login();
  const desk = await room(t, "#chat", { server: other.server });
  await desk.page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  const address = await startChat(desk);
  const chat = (prompt) => fixtureTurn(desk, address, prompt);
  const change = (op, args) => operatorChange(desk, "/server", { op, ...args });
  const local = (operation = "read", args = {}) =>
    desk.call("/local/_auth", "auth.access." + operation, {
      host: "/local",
      args,
    });
  const decide = (id, op) => operatorChange(desk, "/local", { op, id });
  const launch = () => chat("launch");
  assert.deepEqual(await launch(), { denied: true });
  await change("approve", { id: (await chat("request publish")).id });
  await chat("publish skills");
  assert.deepEqual(await launch(), { denied: true });
  await change("deny", { id: (await chat("request launch")).id });
  assert.deepEqual(await launch(), { denied: true });
  const request = await chat("request launch");
  await change("approve", { id: request.id });
  for (const invalid of ["range", "override"])
    assert.deepEqual(await chat("launch " + invalid), { denied: true });
  const headless = await chat("launch headless");
  assert.equal(headless.status, "started", JSON.stringify(headless));
  assert.equal(
    (await desk.call(headless.browserAddress, "tally.add", { amount: 2 }))
      .count,
    2,
  );
  assert.ok(!(await local()).pending.some((r) => r.subject.id === headless.id));
  const receipt = await launch();
  assert.equal(receipt.status, "started", JSON.stringify(receipt));
  assert.match(receipt.browserAddress, /^\/apps\/demo-tally-panel-/);
  assert.match(receipt.build, /^sha256:/);
  assert.deepEqual(await launch(), { ...receipt, status: "running" });
  const state = await local();
  const pending = state.pending.filter((r) => r.subject.id === receipt.id);
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0].role.actions, ["world.allocate"]);
  assert.equal(pending[0].package.build, receipt.build);
  const from = (actor, to, type, payload = {}) =>
    desk.worker().evaluate(
      ([actor, to, type, payload]) => {
        const host = globalThis.testHost;
        return host.rpc(host.entries.get(actor), to, type, payload);
      },
      [actor, to, type, payload],
    );
  for (const [target, action] of [
    ["/world", "world.allocate"],
    ["/world/shell", "shell.contribute"],
    ["/local/services", "app.call"],
    ["/local/_packages", "packages.install"],
    ["/local/_auth", "auth.access.change"],
  ])
    await assert.rejects(
      from(
        receipt.browserAddress,
        target,
        action,
        action === "world.allocate" ? { width: 3, depth: 3 } : {},
      ),
      /PermissionDenied/,
    );
  assert.ok(!state.assignments.some((a) => a.subject === receipt.id));
  const areas = async () =>
    (await desk.call("/world", "screen.snapshot")).areas;
  assert.ok(!(await areas()).some((s) => s.owner === receipt.browserAddress));
  assert.ok(
    !(await other.call("/local/_registry", "registry.list")).actors.some(
      (a) => a.address === receipt.browserAddress,
    ),
  );
  // Knowing a grant ID cannot turn an administrative sender into the
  // enrolled decision maker. A replacement grant cannot accept an old reply.
  const offer = {
    op: "approve",
    id: pending[0].id,
    authority: state.approvalGrant,
  };
  await assert.rejects(
    local("change", { ...offer, policyVersion: state.policyVersion }),
    /invalid approval grant/,
  );
  await operatorChange(desk, "/local", {
    op: "revoke-approval",
    authority: state.approvalGrant,
  });
  await assert.rejects(
    operatorChange(desk, "/local", offer),
    /invalid approval grant/,
  );
  await operatorChange(desk, "/local", { op: "enable-approval" });
  await assert.rejects(
    operatorChange(desk, "/local", offer),
    /invalid approval grant/,
  );
  assert.equal((await local()).pending[0].id, offer.id);
  await decide(pending[0].id, "approve");
  await desk.page.waitForFunction(() =>
    window.frame.scene.controls.some((c) => c.action === "increment"),
  );
  await desk.key("Home");
  await desk.press("increment");
  assert.equal(
    (await desk.call(receipt.browserAddress, "get-state")).state.count,
    1,
  );
  const beacon = await chat("launch beacon");
  const own = (await local()).pending.filter((r) => r.subject.id === beacon.id);
  const world = own.find((r) => r.role.name === "allocate-world");
  const shell = own.find((r) => r.role.name === "shell-application");
  await decide(world.id, "deny");
  assert.equal(
    (
      await from(beacon.browserAddress, "/local/access", "access.status", {
        id: world.id,
      })
    ).status,
    "denied",
  );
  await decide(shell.id, "approve");
  assert.ok(!(await areas()).some((s) => s.owner === beacon.browserAddress));
  await local("change", {
    op: "assign",
    role: world.role.id,
    subject: beacon.id,
    policyVersion: (await local()).policyVersion,
  });
  await desk.page.waitForFunction(
    (owner) => window.frame.scene.areas.some((s) => s.owner === owner),
    beacon.browserAddress,
  );
  await desk.key("Home");
  const signal = (await areas()).find((s) => s.owner === beacon.browserAddress);
  // Its floor is there before the application has joined the menu or drawn
  // anything.
  const shown = async (action) => {
    await desk.page.waitForFunction(
      (action) => window.frame.scene.controls.some((c) => c.action === action),
      action,
    );
    await desk.refresh();
  };
  await desk.press("menu:agents");
  await shown("window:" + signal.address);
  await desk.press("window:" + signal.address);
  assert.equal(desk.current.scene.grid.active, signal.address);
  await shown("toggle");
  await desk.press("toggle");
  assert.equal(
    (await desk.call(beacon.browserAddress, "get-state")).state.high,
    true,
  );
  const before = await serverAccess(desk);
  const role = before.history.find((r) => r.id === request.id).role.id;
  const binding = before.assignments.find((b) => b.role === role).id;
  await change("revoke", { binding });
  assert.deepEqual(await launch(), { denied: true });
  assert.ok((await areas()).some((s) => s.owner === receipt.browserAddress));
  assert.deepEqual(desk.failures, []);
});

test("server access reviews publish requests across reloads and enforces revocation", {
  timeout: 150000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  const { page } = desk;
  await desk.login();
  const address = await startChat(desk);
  const chat = (prompt) => fixtureTurn(desk, address, prompt);
  const denied = async () =>
    assert.deepEqual(await chat("publish"), { allowed: false, denied: true });
  await denied();
  // Observe two actual peer heartbeats. The tray stays live without
  // sending a count request between them, even with no visible panel.
  const reads = await desk.worker().evaluate(async () => {
    const host = globalThis.testHost;
    const peer = host.peers.get("/server");
    const rpc = host.rpc.bind(host);
    globalThis.accessReads = 0;
    host.rpc = (entry, to, kind, ...rest) => {
      if (kind === "auth.access.count") globalThis.accessReads++;
      return rpc(entry, to, kind, ...rest);
    };
    const heartbeat = peer.onSnapshot;
    let beats = 0;
    await new Promise((resolve) => {
      peer.onSnapshot = () => {
        heartbeat();
        if (++beats === 2) {
          peer.onSnapshot = heartbeat;
          resolve();
        }
      };
    });
    return globalThis.accessReads;
  });
  assert.equal(reads, 0);
  await assert.rejects(
    desk.call("/server/_auth", "auth.access.subscribe"),
    /PermissionDenied/,
  );
  await assert.rejects(
    desk.call("/local/_auth", "auth.access.changed"),
    /Unknown access authority/,
  );
  const request = await chat("request publish");
  assert.equal(request.status, "pending");
  assert.deepEqual(
    request.roles.find((r) => r.name === "registry-publisher").actions,
    ["packages.publish"],
  );
  await accessShield(page, 1);
  assert.equal(await desk.worker().evaluate(() => globalThis.accessReads), 1);
  await page.reload();
  await desk.refresh();
  const dialog = page.getByRole("dialog", { name: "Access control" });
  const press = (name) =>
    dialog.getByRole("button", { name, exact: true }).click();
  const wait = (text) =>
    dialog.getByText(text, { exact: true }).filter({ visible: true }).waitFor();
  const review = async () => {
    const { x, y } = await accessShield(page, 1);
    await page.mouse.click(x, y);
    await wait("Publish @chat-fixture.");
    const details = await dialog.getByRole("article").textContent();
    for (const text of [
      address,
      "/server/_packages",
      "packages.publish",
      "Share this package with other applications.",
    ])
      assert.ok(details.includes(text), details);
  };
  await review();
  await press("Deny");
  await wait("Request denied.");
  await page.keyboard.press("Escape");
  // The decided card goes away, so the next press is for the next request.
  await accessShield(page, 0);
  assert.equal((await chat("status " + request.id)).status, "denied");
  await denied();
  const next = await chat("request publish");
  await review();
  await press("Approve");
  await wait("Request approved.");
  const outcome = await chat("status " + next.id);
  assert.equal(outcome.status, "approved");
  assert.ok(!outcome.approval);
  const approved = await serverAccess(desk);
  assert.equal(approved.issued.length, 1);
  const record = approved.issued[0];
  assert.equal(record.request, next.id);
  assert.equal(record.authority, approved.approvalGrant);
  assert.deepEqual(record.ancestors, [approved.approvalRoot]);
  assert.equal(record.target, "/server/_packages");
  assert.equal(record.permissions[0].action, "packages.publish");
  assert.equal(record.subject.address, address);
  assert.equal(approved.assignments[0].issued, record.id);
  await press("Approvals");
  await press("Stop approvals here");
  await wait("Approval authority revoked. Existing grants remain in place.");
  assert.equal((await serverAccess(desk)).approvalGrant, null);
  assert.deepEqual(await chat("publish"), {
    allowed: true,
    denied: false,
    published: "@chat-fixture@1.0.0",
  });
  assert.deepEqual(await chat("publish skills"), [
    { id: "@demo/tally@1.0.0", builds: 2 },
    { id: "@demo/beacon@1.0.0", builds: 1 },
    { id: "@demo/tally-panel@1.0.0", builds: 1 },
  ]);
  await press("Assignments");
  await dialog
    .getByRole("button", { expanded: false })
    .filter({ hasText: "registry-publisher" })
    .click();
  await press("Revoke role");
  await wait("Assignment revoked.");
  assert.equal((await chat("status " + next.id)).status, "revoked");
  await denied();
  await press("Roles");
  await press("New role");
  await dialog.getByLabel("Role name").fill("builder");
  await dialog.getByText("packages.build", { exact: true }).click();
  await press("Create role");
  await wait("Role created. Assign it to grant access.");
  await press("Assignments");
  await dialog
    .getByLabel("Role", { exact: true })
    .selectOption({ label: "builder" });
  await press("Assign role");
  await wait("Role assigned.");
  const state = await serverAccess(desk);
  assert.equal(state.assignments.length, 1);
  assert.equal(
    state.assignments[0].role,
    state.roles.find((r) => r.name === "builder").id,
  );
  assert.equal(
    state.assignments[0].subject,
    state.actors.find((a) => a.address === address).id,
  );
  assert.deepEqual(state.history.map((r) => r.status).sort(), [
    "denied",
    "revoked",
  ]);
  await denied();
});

// What the row of an agent says while the list is open.
const agentRow = (desk, address) =>
  desk.page.evaluate((id) => {
    const { controls, overlay } = window.frame.scene;
    const at = controls.find((c) => c.action === "agent:" + id);
    if (!at) return;
    const parts = overlay.parts.filter(
      (p) =>
        p.x >= at.x &&
        p.x < at.x + at.width &&
        p.y >= at.y &&
        p.y < at.y + at.height,
    );
    return {
      y: at.y,
      text: parts.flatMap((p) => p.label ?? []).join("|"),
      // The same shapes as on its floor: "none" is two empty places.
      mark: parts
        .filter((p) => p.finish === "mark")
        .map((p) => p.state ?? "none")[0],
    };
  }, chatId(address));
async function waitForAgent(desk, address, pattern, mark) {
  let found;
  for (let n = 0; n < 200; n++) {
    found = await agentRow(desk, address);
    if (found && pattern.test(found.text) && (!mark || found.mark === mark))
      return found;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`${pattern} in ${JSON.stringify(found)}`);
}

test("the list follows agents on every screen, with their windows, and Waiting has what needs an answer", {
  timeout: 360000,
}, async (t) => {
  // Two tabs of one sign-in. Only one of them opens Chat.
  const other = await room(t, "#world", { chatFixture: true });
  await other.page.emulateMedia({ reducedMotion: "reduce" });
  await other.login();
  const desk = await room(t, "#chat", { server: other.server, as: other });
  const { page } = desk;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await desk.refresh();
  // The empty layout of the first tab is the saved one.
  if (!desk.current.scene.areas.length) await desk.key("c");
  const change = (id) => operatorChange(desk, "/server", { op: "approve", id });
  const button = (from, action) =>
    from.page.waitForFunction(
      (action) => window.frame.scene.controls.some((c) => c.action === action),
      action,
    );

  const first = await startChat(desk);
  const second = await startChat(desk);
  await other.press("menu:agents");
  await waitForAgent(other, first, /Codex\|.*Nothing asked yet/);
  await waitForAgent(other, second, /Nothing asked yet/);
  // The first agent works and finishes behind the second. Nobody has seen it.
  await desk.call(first, "chat.send", { prompt: "chat-fixture: stream one" });
  await waitForAgent(other, first, /Writes|Thinks/, "busy");
  await waitForAgent(other, first, /Finished/, "done");
  // While it works, the row has the step. It stands above the others when the
  // list opens, and nothing moves under the pointer until then.
  const places = async () => [
    (await agentRow(other, first)).y,
    (await agentRow(other, second)).y,
  ];
  const before = await places();
  await desk.call(second, "chat.send", { prompt: "chat-fixture: stream two" });
  await waitForAgent(other, second, /Writes|Thinks/, "busy");
  assert.deepEqual(await places(), before);
  await waitForAgent(other, second, /Finished/, "done");
  assert.deepEqual(await places(), before);
  await other.press("menu:agents");
  await other.press("menu:agents");
  const [idle, latest] = await places();
  assert.ok(latest < idle);
  // Looking at it here also counts there, and after a reload.
  await desk.press("menu:agents");
  await desk.press("agent:" + chatId(first));
  assert.equal(desk.current.selected.address, first);
  await waitForAgent(other, first, /Finished/, "none");
  await page.reload();
  await desk.refresh();
  await desk.press("menu:agents");
  await waitForAgent(desk, first, /Finished/, "none");
  await waitForAgent(desk, second, /Finished/);
  // An assistant reads the applications and not this list.
  await other.press("agents:access");
  await other.page.keyboard.press("Escape");

  // An agent's window stands below it. Its card says who opened it.
  await desk.press("agent:" + chatId(second));
  await change((await fixtureTurn(desk, second, "request publish")).id);
  await fixtureTurn(desk, second, "publish skills");
  await change((await fixtureTurn(desk, second, "request launch")).id);
  const panel = await fixtureTurn(desk, second, "launch");
  assert.equal(panel.status, "started", JSON.stringify(panel));
  await button(desk, "press:review");
  // The card can be there before the list knows who opened the window.
  await page.waitForFunction(() =>
    window.frame.scene.overlay.parts.some((p) =>
      /^A window of Codex · /.test(p.label),
    ),
  );
  await desk.refresh();
  const labels = () =>
    desk.current.scene.overlay.parts.flatMap((p) => p.label ?? []);
  assert.ok(labels().includes("1 waiting"), JSON.stringify(labels()));
  assert.ok(!labels().some((l) => l.includes(panel.browserAddress)));
  // Folding keeps the count, and only the trusted prompt decides.
  await desk.press("menu:waiting");
  assert.ok(labels().includes("1 waiting"));
  assert.ok(
    !desk.current.scene.controls.some((c) => c.action === "press:review"),
  );
  await page.keyboard.press("w");
  await button(desk, "press:review");
  await desk.refresh();
  const { x, y } = center(desk.current.scene, "press:review");
  await page.mouse.click(x, y);
  const dialog = page.getByRole("dialog", { name: "Access control" });
  await dialog.getByRole("button", { name: "Approve" }).click();
  await dialog.getByText("Request approved.").waitFor();
  await page.keyboard.press("Escape");
  await page.waitForFunction(
    () =>
      !window.frame.scene.controls.some((c) => c.action === "menu:waiting") &&
      window.frame.scene.areas.length === 2,
  );
  await desk.refresh();
  const area = desk.current.scene.areas.find(
    (a) => a.owner === panel.browserAddress,
  );
  // Its agent is in front in Chat, so its floor belongs to the one of Chat.
  assert.equal(
    area.connectTo,
    desk.current.scene.areas.find((a) => a.owner === "/apps/chat").address,
  );
  await desk.press("menu:agents");
  const under = desk.current.scene.controls.find(
    (c) => c.action === "window:" + area.address,
  );
  const above = await agentRow(desk, second);
  assert.ok(under.y > above.y && under.y - above.y < 60);
  // It stays with its agent when the page comes back.
  await page.keyboard.press("Escape");
  await desk.next("screen.dismiss");
  await page.reload();
  await page.waitForFunction(() => window.frame?.scene.areas?.length === 2);
  await desk.refresh();
  await desk.press("menu:agents");
  const back = desk.current.scene.controls.find((c) =>
    c.action.startsWith("window:"),
  );
  const owner = await agentRow(desk, second);
  assert.ok(back.y > owner.y && back.y - owner.y < 60);
  await desk.press("close:" + back.action.slice(7));
  await page.waitForFunction(() => window.frame.scene.areas.length === 1);
  await desk.refresh();
  assert.equal(desk.current.scene.overlay.menu, "agents");
  await desk.key("Escape");

  // An agent that is gone leaves the list on every screen.
  await desk.call(second, "chat.delete");
  await other.refresh();
  if (!other.current.scene.overlay.menu) await other.press("menu:agents");
  await other.page.waitForFunction(
    (id) =>
      window.frame.scene.overlay.menu === "agents" &&
      !window.frame.scene.controls.some((c) => c.action === "agent:" + id),
    chatId(second),
  );
  // Another login on this server sees none of it.
  const stranger = await room(t, "#world", { server: desk.server });
  await stranger.login();
  await stranger.press("menu:agents");
  assert.ok(
    !stranger.current.scene.controls.some((c) => c.action.startsWith("agent:")),
  );
  assert.deepEqual([...desk.failures, ...other.failures], []);
});

/** Keeps the messages that the worker lets the World light up. */
function watchLights() {
  window.lights = [];
  const { Worker } = window;
  window.Worker = class extends Worker {
    constructor(...args) {
      super(...args);
      this.addEventListener("message", ({ data }) => {
        // Other lights than those of messages come without signals.
        if (data?.type === "lights")
          window.lights.push(...(data.signals ?? []));
      });
    }
  };
}

test("messages between actors cross the grid as light on the screens of their login", {
  timeout: 240000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true, init: watchLights });
  await desk.login();
  const { page } = desk;
  /** What a screen has shown since the last time, up to one of these kinds. */
  const seen = async ({ page }, ...kinds) => {
    await page.waitForFunction(
      (kinds) => window.lights.some((s) => kinds.includes(s.kind)),
      kinds,
    );
    return page.evaluate(() => window.lights.splice(0));
  };
  const address = await startChat(desk);
  await operatorChange(desk, "/server", {
    op: "approve",
    id: (await fixtureTurn(desk, address, "request role screen-reader")).id,
  });
  // Another screen of the same login, which opens the same Chat, and a screen
  // of another login.
  const other = await room(t, "#world", {
    server: desk.server,
    as: desk,
    init: watchLights,
  });
  const stranger = await room(t, "#world", {
    server: desk.server,
    init: watchLights,
  });
  await stranger.login();
  await other.page.waitForFunction(
    () => window.frame?.scene.areas?.length === 1,
  );
  await page.evaluate(() => window.lights.splice(0));

  // The agent asks actors of the server that have no place in the World. It
  // gets an answer, an error, and nothing from one that goes away.
  const chat = "/apps/chat";
  const importer = (type, payload) =>
    `query ${JSON.stringify([
      "aos_send",
      { to: "/local/importer", type, payload, expectReply: true },
      type === "import.undo",
    ])}`;
  for (const [prompt, to, kind] of [
    ["shell shell.read {}", "shell", "answer"],
    [importer("import.undo", {}), "importer", "failed"],
    [importer("import.run", { leave: true }), "importer", "lost"],
  ]) {
    // Nobody tells the agent that its receiver is gone, so its turn goes on.
    if (kind !== "lost") await fixtureTurn(desk, address, prompt);
    else
      await desk.call(address, "chat.send", {
        prompt: `chat-fixture: ${prompt}`,
      });
    const ids = [];
    for (const screen of [desk, other]) {
      const [begins, ends, ...more] = await seen(screen, kind);
      const { id, ...rest } = begins;
      assert.deepEqual(rest, {
        ...{ kind: "ask", by: "agent", from: chat, to, count: 1 },
      });
      assert.deepEqual([ends, more], [{ id, kind }, []]);
      ids.push(id);
    }
    assert.equal(ids[0], ids[1]);
  }
  // Nothing of it is left for a screen that connects now.
  await other.page.reload();
  await other.page.waitForFunction(
    () => window.frame?.scene.areas?.length === 1,
  );
  await other.page.waitForTimeout(1500);
  assert.deepEqual(await other.page.evaluate(() => window.lights), []);
  assert.deepEqual(await stranger.page.evaluate(() => window.lights), []);

  // A light runs for a moment, and never without a place.
  let serial = 0;
  const show = async (from, to) =>
    (
      await desk.call("/world", "screen.signals", {
        signals: [{ id: `test-${++serial}`, kind: "tell", from, to }],
      })
    ).seconds;
  const seconds = await show(chat, "demo/far");
  assert.ok(seconds > 0.5 && seconds < 5, String(seconds));
  assert.equal(await show("demo/near", "demo/far"), 0);
  assert.equal(await show(chat, desk.current.scene.areas[0].address), 0);
  assert.deepEqual(
    [desk, other, stranger].flatMap((d) => d.failures),
    [],
  );
});

test("a screen that reloads shows the questions that are still open", {
  timeout: 120000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true, init: watchLights });
  await desk.login();
  const { page } = desk;
  const address = await startChat(desk);
  const shown = async (kind) => {
    await page.waitForFunction(
      (kind) => window.lights.some((s) => s.kind === kind),
      kind,
    );
    return page.evaluate(() => window.lights.splice(0));
  };
  const ask = (payload) => {
    const message = { to: "/local/importer", type: "import.run", payload };
    const query = JSON.stringify(["aos_send", message]);
    const prompt = `chat-fixture: query ${query}`;
    return desk.call(address, "chat.send", { prompt });
  };
  // It never gets an answer.
  await ask({});
  const [asked] = await shown("ask");
  assert.deepEqual([asked.to, asked.resting], ["importer", undefined]);
  await page.reload();
  await page.waitForFunction(() => window.frame?.scene.areas?.length === 1);
  const again = await shown("ask");
  assert.deepEqual(
    again.map(({ id, resting }) => [id, resting]),
    [[asked.id, true]],
  );
  // Its receiver goes away, so nobody can tell what became of it.
  await ask({ leave: true });
  const over = await shown("lost");
  assert.ok(over.some(({ id, kind }) => id === asked.id && kind === "lost"));
  assert.deepEqual(desk.failures, []);
});

test("a window can close while the light of a message is on its way to it", {
  timeout: 120000,
}, async (t) => {
  const desk = await room(t, "#app/chat", { chatFixture: true });
  await desk.login();
  const { page } = desk;
  let serial = 0;
  const show = (to, kind) =>
    desk.call("/world", "screen.signals", {
      signals: [{ id: `test-${++serial}`, kind, from: "demo/far", to }],
    });
  // While it runs, and while the floor ripples from it.
  for (const [left, kind] of [
    [1.2, "tell"],
    [0.5, "tell"],
    [0.5, "ask"],
  ]) {
    await page.waitForFunction(() => {
      const [area] = window.frame.scene.areas;
      return area && Date.now() > area.builtAt + 600;
    });
    await desk.refresh();
    const { address } = desk.current.scene.areas[0];
    const { seconds } = await show(address, kind);
    assert.ok(seconds > left, String(seconds));
    await page.waitForTimeout(1000 * (seconds - left));
    await desk.key("c");
    await page.waitForFunction(() => window.frame.scene.areas.length === 0);
    assert.equal((await show(address, kind)).seconds, 0);
    await desk.key("c");
  }
  assert.deepEqual(desk.failures, []);
});

test("two screens of a login can each show another conversation", {
  timeout: 180000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  await desk.login();
  const first = await startChat(desk);
  // It opens with what the first one shows.
  const other = await room(t, "#world", { server: desk.server, as: desk });
  await other.page.waitForFunction(
    () => window.frame?.scene.areas?.length === 1,
  );
  await other.refresh();
  const second = await startChat(other);
  assert.notEqual(second, first);
  // Each saves what it shows, without asking for what the other one saved.
  await fixtureTurn(desk, first, "shell shell.read {}");
  await waitForSelection(desk, "completed");
  await fixtureTurn(other, second, "shell shell.read {}");
  await waitForSelection(other, "completed");
  assert.equal(desk.current.selected.address, first);
  assert.equal(other.current.selected.address, second);
  assert.deepEqual([...desk.failures, ...other.failures], []);
});

test("web chat and its provider share a server identity with scoped discovery", {
  timeout: 120000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  await desk.login();
  const address = await startChat(desk);
  const localAddress = address.replace("/server/", "/local/");
  const registry = "/server/_registry";
  const list = async (d) => (await d.call(registry, "registry.list")).actors;
  const own = (await list(desk)).find((a) => a.address === address);
  assert.ok(own);
  const { actor, description } = await desk.call(
    registry,
    "registry.describe",
    { address },
  );
  assert.deepEqual(actor, own);
  assert.ok(description.messages.review && description.messages["chat.send"]);
  assert.ok(
    (await desk.call("/local/_registry", "registry.list")).actors.some(
      (a) => a.address === "/apps/chat",
    ),
  );
  const appCall = (from, path, action) =>
    desk.worker().evaluate(
      ([from, path, action]) => {
        const host = globalThis.testHost;
        return host.rpc(host.entries.get(from), "/local/services", "app.call", {
          path,
          action,
          data: {},
        });
      },
      [from, path, action],
    );
  assert.ok(
    (await appCall("/apps/chat", "_registry", "registry.list")).actors.some(
      (a) => a.id === own.id,
    ),
  );
  await assert.rejects(
    appCall("/apps/notifications", address.slice(8), "chat.history"),
  );
  await assert.rejects(
    appCall("/apps/notifications", address.slice(8), "chat.subscribe"),
  );
  await assert.rejects(
    desk.call("/local/services/events", "app.event", {
      app: "chat",
      path: address.slice(8),
      listener: "spoof",
      action: "chat.subscribe",
      data: { reset: true },
    }),
    /subscription unavailable/,
  );
  for (const [to, kind] of [
    [address, "review"],
    [address, "get-state"],
    ["/server/_auth", "auth.access.read"],
    ["/server/os/process", "process.open"],
    ["/server/_packages", "packages.publish"],
  ])
    await assert.rejects(desk.call(to, kind, {}), /PermissionDenied/);
  const other = await room(t, "#chat", { server: desk.server });
  await other.login();
  assert.ok(!(await list(other)).some((a) => a.id === own.id));
  await assert.rejects(other.call(registry, "registry.describe", { address }));
  await assert.rejects(other.call(address, "chat.history"));
  await assert.rejects(
    other.call(address, "chat.subscribe", { listener: "foreign" }),
  );
  await startChat(other);
  const foreign = await serverAccess(other);
  assert.ok(!foreign.actors.some((a) => a.id === own.id));
  await assert.rejects(
    serverAccess(other, "change", {
      policyVersion: foreign.policyVersion,
      op: "assign",
      subject: own.id,
      role: foreign.roles[0].id,
    }),
    /Actor unavailable/,
  );
  await assert.rejects(
    desk.worker().evaluate(() => {
      const host = globalThis.testHost;
      return host.rpc(
        host.entries.get("/apps/chat"),
        "/local/_auth",
        "auth.access.read",
        {
          host: "/server",
          args: {},
        },
      );
    }),
    /PermissionDenied/,
  );
  await assert.rejects(
    serverAccess(desk, "change", {
      policyVersion: (await serverAccess(desk)).policyVersion,
      op: "create",
      name: "launch",
      target: foreign.targets[0].id,
      actions: ["packages.spawn"],
    }),
    /outside the operator catalog/,
  );
  const evidence = await fixtureTurn(desk, address, "environment");
  assert.deepEqual(evidence.hosts, ["/local", "/browser", "/browser-2"]);
  assert.deepEqual(
    evidence.actors.filter((a) => a.address.startsWith("/local/codex/")),
    [{ ...own, address: localAddress }],
  );
  assert.deepEqual(evidence.allowedActions, ["packages.list"]);
  assert.ok(
    evidence.knowsContext && evidence.listed && evidence.denied,
    JSON.stringify(evidence),
  );
  const request = await fixtureTurn(desk, address, "request publish");
  const theirs = await serverAccess(other);
  assert.equal(theirs.pending.length, 0);
  await assert.rejects(
    serverAccess(other, "change", {
      policyVersion: theirs.policyVersion,
      op: "approve",
      id: request.id,
    }),
    /already decided or expired/,
  );
  assert.equal((await serverAccess(desk)).pending[0].id, request.id);
  await desk.call(address, "chat.delete");
  assert.ok(!(await list(desk)).some((a) => a.id === own.id));
  assert.equal((await serverAccess(desk)).history[0].status, "expired");
});

test("chat scopes actor grants to the login, resumes after reload and completes without a viewer", {
  timeout: 120000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  await desk.login();
  const address = await startChat(desk);
  const accepted = await desk.call(address, "chat.send", {
    prompt: "chat-fixture: stream after disconnect",
  });
  assert.equal(accepted.status, "accepted");
  const next = await desk.call(address, "chat.send", { prompt: "too early" });
  assert.equal(next.status, "queued");
  assert.equal(
    (await desk.call(address, "chat.queue.remove", { id: next.id })).status,
    "removed",
  );
  const { page } = desk;
  await page.goto("about:blank");
  const second = await room(t, "#chat", { server: desk.server });
  await second.login();
  assert.deepEqual(await second.call("/server/session", "chat.list"), {
    chats: [],
  });
  await assert.rejects(second.call(address, "chat.history"));
  await assert.rejects(second.call(address, "chat.delete"));
  await assert.rejects(
    second.call(address, "chat.send", { prompt: "blocked" }),
  );
  const muse = await startChat(second, "pick:provider", "provider:muse");
  assert.equal(
    (await second.call(muse, "chat.send", { prompt: "chat-fixture: private" }))
      .status,
    "accepted",
  );
  await page.goto(desk.server.url + "#chat");
  await desk.refresh();
  const { chats } = await desk.call("/server/session", "chat.list");
  assert.equal(chats.length, 1);
  assert.equal(chats[0].status, "completed");
  assert.equal(chats[0].id, chatId(address));
  assert.equal(desk.current.selected.address, address);
  assert.equal(desk.current.selected.turns, 1);
  const history = await desk.call(address, "chat.history");
  assert.equal(
    history.messages[1].text,
    "Codex received chat-fixture: stream after disconnect",
  );
  assert.equal(
    (await second.call(muse, "chat.history")).messages[1].text,
    "Muse received chat-fixture: private",
  );
  assert.deepEqual(desk.failures, []);
  assert.deepEqual(second.failures, []);
});
// Straight to one conversation, the way another client would use it.
function conversation(desk, address) {
  const ask = (type, payload = {}) => desk.call(address, type, payload);
  const history = () => ask("chat.history");
  async function until(test, what) {
    let page;
    for (let n = 0; n < 250; n++) {
      page = await history();
      if (test(page)) return page;
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    assert.fail(`${what}: ${JSON.stringify([page.chat, page.queue])}`);
  }
  return {
    ask,
    history,
    until,
    send: (prompt, more = {}) => ask("chat.send", { prompt, ...more }),
    status: (status) => until(({ chat }) => chat.status === status, status),
    /** A turn that holds until somebody stops it. */
    async hold(prompt = "stop-fixture: talk", more = {}) {
      const ack = await ask("chat.send", { prompt, ...more });
      assert.equal(ack.status, "accepted");
      // Antigravity shows a reply only once it is complete.
      if (address.includes("/agy/"))
        await new Promise((resolve) => setTimeout(resolve, 2000));
      else
        await until(
          ({ messages }) => messages.at(-1).text?.includes("Half an answer."),
          "Half an answer",
        );
      return ack.request;
    },
    async stop() {
      const { chat } = await history();
      return ask("chat.stop", { request: chat.request });
    },
    prompts: async () =>
      (await history()).messages.flatMap(({ prompt }) => prompt ?? []),
  };
}
const newChat = async (desk, provider = "codex") => {
  const { models } = await desk.call("/server/" + provider, "chat.options");
  const { id: model, defaultEffort: effort } =
    models.find((m) => m.isDefault) ?? models[0];
  const made = await desk.call("/server/" + provider, "chat.create", {
    model,
    effort,
  });
  assert.equal(made.status, "created", JSON.stringify(made));
  await desk.call("/server/session", "chat.list");
  return conversation(desk, `/server/${provider}/${made.chat.id}`);
};

test("a stop ends only the turn it names, from any screen, and the next message goes on", {
  timeout: 180000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  await desk.login();
  const other = await room(t, "#chat", { server: desk.server, as: desk });
  await other.refresh();
  await Promise.all(
    ["codex", "claude", "agy", "muse"].map(async (provider) => {
      const chat = await newChat(desk, provider);
      const address = (await chat.history()).chat;
      assert.equal(address.stop, true, provider);
      const request = await chat.hold();
      await other.call("/server/session", "chat.list");
      const there = conversation(other, `/server/${provider}/${address.id}`);
      assert.deepEqual(await there.ask("chat.stop", { request: "another" }), {
        status: "ended",
      });
      // Both screens press at the same moment, and one of them twice.
      const replies = await Promise.all([
        chat.ask("chat.stop", { request }),
        there.ask("chat.stop", { request }),
        there.ask("chat.stop", { request }),
      ]);
      for (const { status } of replies)
        assert.match(status, /^(stopping|ended)$/, provider);
      assert.ok(replies.some(({ status }) => status === "stopping"));
      const stopped = await there.status("stopped");
      const reply = stopped.messages.at(-1);
      assert.equal(reply.status, "stopped");
      assert.equal(
        (reply.text ?? "").trim(),
        provider === "agy" ? "" : "Half an answer.",
        provider,
      );
      assert.ok(!stopped.chat.stopping);
      assert.equal((await chat.ask("chat.stop", { request })).status, "ended");
      // It still knows what the stopped turn was about.
      assert.equal(
        (await chat.send("stop-fixture: context")).status,
        "accepted",
        provider,
      );
      const { messages } = await chat.status("completed");
      const context = JSON.parse(messages.at(-1).text);
      assert.ok(
        context.known.includes("stop-fixture: talk") ||
          JSON.stringify(context.quoted).includes("stop-fixture: talk"),
        `${provider}: ${messages.at(-1).text}`,
      );
    }),
  );
  // The turn that ends at the same moment has simply ended.
  const late = await newChat(desk);
  await late.hold("stop-fixture: late");
  assert.equal((await late.stop()).status, "stopping");
  const done = await late.status("completed");
  assert.match(done.messages.at(-1).text, /The whole answer\./);
  assert.deepEqual(desk.failures, []);
  assert.deepEqual(other.failures, []);
});

test("steps read as sentences, a stop preserves accepted dispatches and no payload reaches a screen", {
  timeout: 120000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  const { page } = desk;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1280, height: 800 });
  // Everything the server sends to this browser.
  let received = "";
  page.on("websocket", (socket) =>
    socket.on("framereceived", ({ payload }) => {
      received += payload.toString("utf8");
    }),
  );
  await desk.login();
  const address = await startChat(desk);
  const chat = conversation(desk, address);
  // A silent recipient leaves the provider free to continue.
  await desk.press("menu:agents");
  await chat.hold("chat-fixture: steps hold");
  const running = (await chat.history()).messages.at(-1).tools;
  assert.deepEqual(
    running.map(({ text, status, reason }) => [text, status, reason]),
    [
      ["Looked for actors", "completed", undefined],
      ["Looked at what Importer can do", "completed", undefined],
      ["Read the skill aos-build-actor", "completed", undefined],
      ["Read the skill aos-build-application", "completed", undefined],
      ["Asked Importer to check the last import", "completed", undefined],
      ["Asked Importer to check the last import", "completed", undefined],
      [running[6].text, "completed", undefined],
      ["Asked Importer to undo the last import", "completed", undefined],
      ["Asked Packages to publish a package", "failed", "No access"],
      ["Asked Importer to run the nightly import", "completed", undefined],
    ],
  );
  // Another actor worded this one. It stays one bounded line of plain text.
  assert.match(running[6].text, /^Asked Importer/);
  assert.ok(running[6].text.length <= 96);
  assert.doesNotMatch(running[6].text, /[\p{C}\n]/u);
  for (const call of running)
    assert.deepEqual(
      Object.keys(call).filter(
        (key) =>
          !["name", "kind", "status", "text", "elapsedMs", "reason"].includes(
            key,
          ),
      ),
      [],
    );
  // The window and the list of agents say the same about the current step.
  await waitForAgent(desk, address, /Writes/, "busy");
  await chat.stop();
  const { messages } = await chat.status("stopped");
  assert.deepEqual(
    [messages.at(-1).tools.at(-1).text, messages.at(-1).tools.at(-1).status],
    ["Asked Importer to run the nightly import", "completed"],
  );
  await waitForAgent(desk, address, /Stopped by you/, "none");
  assert.ok(received.includes("Asked Packages to publish a package"));
  assert.ok(!received.includes("secret-in-a-payload"));
  assert.ok(!received.includes("deadline expired for"));
  assert.deepEqual(desk.failures, []);
});

// What the World hears about its floors, in order: what applications tell of
// their own, or what the Shell says with a message of this `type`.
/** Opens a conversation from the list of agents, as the user does. */
async function openAgent(desk, id) {
  const row = `agent:${id}`;
  await desk.refresh();
  await desk.press("menu:agents");
  await desk.page.waitForFunction(
    (row) => window.frame.scene.controls.some((c) => c.action === row),
    row,
  );
  await desk.page.waitForTimeout(400);
  await desk.refresh();
  await desk.press(row);
}
async function floorNews(desk) {
  await desk.worker().evaluate(() => {
    const host = globalThis.testHost;
    const { rpc } = host;
    globalThis.floorNews = [];
    host.rpc = function (from, to, type, payload, ...rest) {
      if (
        /^(world\.configure|area\.reposition|screen\.(called|floors|hand|view))$/.test(
          type,
        )
      )
        globalThis.floorNews.push({
          from: type === "world.configure" ? from.actor.address : type,
          payload,
        });
      return rpc.call(this, from, to, type, payload, ...rest);
    };
  });
  return async (from = "/apps/chat") =>
    (await desk.worker().evaluate(() => globalThis.floorNews))
      .filter((news) => news.from === from)
      .map(({ payload }) => payload);
}
/** The floor of an application once `test` holds for it. */
async function floorOf(desk, owner, test, what) {
  let floor;
  for (let n = 0; n < 250; n++) {
    const { areas } = await desk.call("/world", "screen.snapshot");
    floor = areas.find((area) => area.owner === owner);
    if (floor && test(floor)) return floor;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  assert.fail(`${what}: ${JSON.stringify(floor)}`);
}

test("the floor of Chat shows the steps of a turn and how it ended", {
  timeout: 240000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  const { page } = desk;
  const pages = process.env.AOS_TEST_SHOTS;
  const shot = async (name) =>
    pages && (await page.screenshot({ path: join(pages, `${name}.png`) }));
  await page.setViewportSize({ width: 1280, height: 800 });
  await desk.login();
  const news = await floorNews(desk);
  const floor = (test, what) => floorOf(desk, "/apps/chat", test, what);
  const address = await startChat(desk);
  const chat = conversation(desk, address);

  // Ten steps, and then the agent thinks. A refused step is a step as well.
  await chat.hold("chat-fixture: steps hold");
  const busy = await floor(({ work }) => work?.done === 10, "ten steps");
  assert.equal(busy.state, "busy");
  await shot("floor-steps");
  const steps = (await news()).flatMap(({ work }) => (work ? [work] : []));
  for (const [i, work] of steps.entries()) {
    assert.ok(i === 0 || work.done >= steps[i - 1].done, JSON.stringify(steps));
    // Nobody knows how many there will be, and nothing says what they do.
    assert.deepEqual(Object.keys(work).sort(), ["done", "running"]);
  }
  assert.ok(
    steps.some((work) => work.running),
    JSON.stringify(steps),
  );
  await chat.stop();
  await chat.status("stopped");
  await floor(({ state, work }) => !state && !work, "after a stop");

  // The next turn counts from the start and finishes well. The user looks at
  // it, but it says so until they have seen it.
  await chat.send("chat-fixture: steps");
  await floor(({ work }) => work && work.done < 10, "a new turn");
  await chat.status("completed");
  const done = await floor(({ state }) => state === "done", "a finished turn");
  assert.deepEqual(done.work, { done: 9, running: false });
  await shot("floor-done");

  // The agent asks for a role. That stands on the agent and not here.
  await chat.send("chat-fixture: request role stage-presenter");
  await chat.status("completed");
  await sensed(
    desk,
    "the assistant waits",
    ({ assistant }, { areas }) =>
      assistant.moods.includes("waits") && !areas[0].waits.length,
  );
  await shot("floor-asks");

  // The provider dies in the middle of a turn.
  await chat.send("fail-session");
  const failed = await floor(({ state }) => state === "error", "a failure");
  assert.equal(failed.work.running, false);
  await page.waitForTimeout(1500);
  await shot("floor-failed");
  assert.deepEqual(desk.failures, []);
});

test("a Stage opens from the floor of its agent, shows where it waits, and goes back", {
  timeout: 240000,
}, async (t) => {
  const historyHome = await mkdtemp(join(tmpdir(), "aos-owned-"));
  t.after(() => rm(historyHome, { recursive: true, force: true }));
  const desk = await room(t, "#chat", { chatFixture: true, historyHome });
  const { page } = desk;
  const pages = process.env.AOS_TEST_SHOTS;
  const shot = async (name) =>
    pages && (await page.screenshot({ path: join(pages, `${name}.png`) }));
  await page.setViewportSize({ width: 1280, height: 800 });
  await desk.login();
  const news = await floorNews(desk);
  const address = await startChat(desk);
  const chat = (prompt) => fixtureTurn(desk, address, prompt);
  const send = (to, type, payload = {}) =>
    chat(`send ${to} ${type} ${JSON.stringify(payload)}`);
  const floor = (test, what) => floorOf(desk, "/apps/stages", test, what);
  await operatorChange(desk, "/server", {
    op: "approve",
    id: (await chat("request role stage-presenter")).id,
  });
  const { stage } = await send("/local/stages", "stage.open", {
    title: "Deploy",
    elements: [
      {
        id: "where",
        type: "choice",
        label: "Where to?",
        options: ["Staging", "Production"],
      },
      { id: "row", type: "group", arrange: "row", label: "Then" },
      { id: "later", type: "button", label: "Not now", in: "row" },
      {
        id: "go",
        type: "button",
        label: "Deploy it",
        emphasis: "high",
        in: "row",
      },
    ],
  });
  const opened = await floor(({ waits }) => waits.length, "a question");
  await shot("stage-opens");
  const home = await floorOf(desk, "/apps/chat", () => true, "Chat");
  assert.equal(opened.connectTo, home.address);
  assert.equal(opened.state, "attention");
  assert.equal(opened.waits[0].id, stage);
  // It is in front of the panel, and in front of the middle of what waits there,
  // which are all controls whose action begins with this.
  const inFront = async (begin, { x, waits: [{ column, row }] }) => {
    const controls = await (
      await page.waitForFunction((begin) => {
        const found = window.frame.scene.controls.filter(
          (c) => c.action.startsWith(begin) && c.application === "/apps/stages",
        );
        return found.length && found;
      }, begin)
    ).jsonValue();
    const { view, areas } = await page.evaluate(() => window.frame.scene);
    const [tx, , tz, yaw, , h] = view;
    const a = (yaw * Math.PI) / 180;
    const { z } = areas.find((area) => area.owner === "/apps/stages");
    const left = Math.min(...controls.map((c) => c.x));
    const right = Math.max(...controls.map((c) => c.x + c.width));
    const middle = (left + right) / 2 - 640;
    const at =
      (middle / (800 / h) + Math.sin(a) * (z + row - tz)) / Math.cos(a) + tx;
    assert.equal(row, 2);
    assert.ok(Math.abs(at - x - column - 0.5) <= 0.75, `${at} ${x} ${column}`);
    return controls[0];
  };
  const press = async (begin, area) => {
    const c = await inFront(begin, area);
    await page.waitForTimeout(450);
    await page.mouse.click(c.x + c.width / 2, c.y + c.height / 2);
  };
  // The question itself comes first, and then its button.
  await page.waitForFunction(() =>
    window.frame.scene.controls.some((c) =>
      ["front", "menu:waiting"].includes(c.action),
    ),
  );
  await desk.refresh();
  if (!desk.current.scene.controls.some((c) => c.action === "front"))
    await desk.press("menu:waiting");
  await page.waitForTimeout(400);
  await desk.refresh();
  await desk.press("front");
  await page.waitForTimeout(1500);
  await shot("stage-asks");
  await press("pick:where:", opened);
  const next = await floor(
    ({ waits: [wait] }) => wait && wait.column !== opened.waits[0].column,
    "the button",
  );
  await press("press:go", next);
  await floor(({ waits }) => !waits.length, "an answer");
  assert.deepEqual(
    (await news("/apps/stages")).filter((n) => n.answer).map((n) => n.answer),
    [{ id: stage }],
  );
  await shot("stage-answered");
  // The access that it had asked for before is no news any more.
  await floorOf(desk, "/apps/chat", ({ waits }) => !waits.length, "Chat");
  await send(stage, "stage.close");
  // Its panel folds up before the floor goes.
  await page.waitForFunction(
    () => !window.frame.scene.areas.some((a) => a.owner === "/apps/stages"),
  );
  assert.deepEqual((await news("/apps/stages")).at(-1), { folded: true });
  await shot("stage-closes");

  // Another conversation is in front. The Stage of this one has no line then.
  const notes = await send("/local/stages", "stage.open", {
    title: "Notes",
    elements: [{ id: "note", type: "text", label: "Nothing to do here." }],
  });
  assert.ok(notes.stage, JSON.stringify(notes));
  await floor(({ connectTo }) => connectTo === home.address, "its own agent");
  const { id: other } = (await (await newChat(desk)).history()).chat;
  await openAgent(desk, other);
  await floor(({ connectTo }) => connectTo === null, "another agent");

  // The application that draws all of them ends without a chance to close.
  const more = await send("/local/stages", "stage.open", {
    title: "More",
    elements: [{ id: "note", type: "text", label: "This one stays." }],
  });
  const standing = async () =>
    (await desk.call("/world", "screen.snapshot")).areas.filter(
      (a) => a.owner === "/apps/stages",
    );
  const until = async (test, what) => {
    for (let n = 0; n < 150; n++) {
      if (await test()) return;
      await page.waitForTimeout(100);
    }
    assert.fail(`${what}: ${JSON.stringify(await standing())}`);
  };
  await until(async () => (await standing()).length === 2, "two Stages");
  await desk
    .worker()
    .evaluate(() =>
      globalThis.testHost.entries.get("/apps/stages").worker.terminate(),
    );
  // The Shell folds their floors and says on a card what is missing.
  await until(async () => !(await standing()).length, "their floors go");
  await page.waitForFunction(() =>
    window.frame.scene.overlay.parts.some(
      (p) => p.label === "This could not be drawn.",
    ),
  );
  await shot("stages-lost");
  // The next change of one of them is drawn by a new application.
  await send(more.stage, "stage.update", {
    set: [{ id: "note", label: "This one is back." }],
  });
  await until(async () => {
    const now = await standing();
    return now.length === 1 && now[0].title === "More";
  }, "the one that changed");
  assert.deepEqual(desk.failures, []);
});

test("a floor answers the pointer, a finger and the focus, and lets go when it is dragged", {
  timeout: 120000,
}, async (t) => {
  const desk = await room(t, "#app/chat", {
    chatFixture: true,
    hasTouch: true,
  });
  const { page } = desk;
  await desk.login();
  const { id } = (await (await newChat(desk)).history()).chat;
  await desk.refresh();
  const news = await floorNews(desk);
  const last = async (type) => (await news(type)).at(-1);
  const until = async (type, test) => {
    for (let n = 0; n < 60; n++) {
      const now = await last(type);
      if (now && test(now)) return now;
      await page.waitForTimeout(50);
    }
    assert.fail(`${type}: ${JSON.stringify(await last(type))}`);
  };
  /** Where a place on the floor of Chat is on the screen, from its middle. */
  const at = (dx, dz) => {
    const { view, areas } = desk.current.scene;
    const { x, z, width, depth, elevation } = areas[0];
    // The one with the focus stands a little higher.
    const box = boxProjection(
      960,
      680,
      view,
    )([x + width / 2 + dx, elevation + 0.22, z + depth / 2 + dz], [0, 0, 0]);
    return [box.x, box.y];
  };
  const { address } = desk.current.scene.areas[0];
  assert.equal(desk.current.scene.grid.active, address);
  const near = (hand, x, z) =>
    hand.address === address &&
    Math.abs(hand.x - x) < 0.2 &&
    Math.abs(hand.z - z) < 0.2;

  await page.mouse.move(...at(-4.5, 1));
  await until("screen.hand", (h) => near(h, -4.5, 1) && !h.pressed);
  await page.mouse.move(...at(-3.5, 1));
  await until("screen.hand", (h) => near(h, -3.5, 1));
  await page.mouse.down();
  await until("screen.hand", (h) => h.pressed === true);
  // It is in the hand now, so no single tile answers any more.
  const [x, y] = at(-3.5, 1);
  await page.mouse.move(x + 30, y + 30, { steps: 4 });
  await until("screen.hand", (h) => !h.address);
  // The floor goes with the hand and not from cell to cell.
  const between = await until("area.reposition", ({ at }) => at);
  assert.equal(between.held, true);
  for (const way of ["x", "z"]) {
    const off = between.at[way] - between[way];
    assert.ok(off && Math.abs(off) <= 0.5, JSON.stringify(between));
  }
  await page.mouse.up();
  const down = await until("area.reposition", ({ held }) => !held);
  assert.ok(!("at" in down) && Number.isInteger(down.x));
  await page.waitForTimeout(900);
  await desk.refresh();
  await page.mouse.move(...at(-4.5, 1));
  await until("screen.hand", (h) => near(h, -4.5, 1));
  await page.mouse.move(8, 400);
  await until("screen.hand", (h) => !h.address);

  // A finger leaves nothing behind.
  await page.touchscreen.tap(...at(-4.5, 1));
  await page.waitForTimeout(500);
  assert.deepEqual(await last("screen.hand"), {});

  // The line of the focus flies along with the camera.
  await page.mouse.click(8, 400);
  await page.waitForFunction(() => !window.frame.scene.grid.active);
  await openAgent(desk, id);
  await until("screen.view", ({ active }) => active === address);
  await page.waitForFunction(
    (address) => window.frame.scene.grid.active === address,
    address,
  );
  assert.deepEqual(desk.failures, []);
});

test("the floor of a crashed application stays broken until the user closes it", {
  timeout: 150000,
}, async (t) => {
  const desk = await room(t, "#world");
  const { page, call, worker } = desk;
  const pages = process.env.AOS_TEST_SHOTS;
  const shot = async (name) =>
    pages && (await page.screenshot({ path: join(pages, `${name}.png`) }));
  await desk.login();
  const news = await floorNews(desk);
  await openProbe(desk);
  await page.waitForTimeout(1800);
  await desk.key("Home");
  await shot("crash-before");
  const mine = ({ areas }) => areas.find((a) => a.owner === probeAddress);
  const probe = mine(desk.current.scene);
  const controls = () =>
    page.evaluate(
      (owner) =>
        window.frame.scene.controls.filter((c) => c.application === owner)
          .length,
      probeAddress,
    );
  // An orderly close leaves nothing.
  await call(probeAddress, "probe.close");
  await page.waitForFunction(() => !window.frame.scene.areas.length);
  assert.ok(!(await news("screen.floors")).at(-1).floors.some((f) => f.broken));
  await call(probeAddress, "probe.open");
  await page.waitForTimeout(1500);

  // Whoever waits for it hears that at once, and not that it is too slow.
  await assert.rejects(call(probeAddress, "probe.crash"), /has crashed/);
  await page.waitForFunction(
    (owner) =>
      globalThis.frame.scene.areas.some((a) => a.owner === owner) &&
      !globalThis.frame.scene.controls.some((c) => c.application === owner),
    probeAddress,
  );
  const known = async () =>
    (await news("screen.floors"))
      .at(-1)
      ?.floors.find((f) => f.address === probeAddress);
  for (let n = 0; n < 50 && !(await known())?.broken; n++)
    await page.waitForTimeout(100);
  assert.equal((await known()).broken, true);
  // The Shell goes on, also if something is sent to it.
  await assert.rejects(call(probeAddress, "probe.configure", { x: 3 }));
  await page.waitForTimeout(1600);
  await shot("crash-broken");
  await desk.key("Home");
  assert.equal(await controls(), 0);
  const left = mine(desk.current.scene);
  assert.equal(left.owner, probeAddress);
  assert.notEqual(left.address, probe.address);

  await desk.press("menu:agents");
  assert.ok(
    desk.current.scene.overlay.parts.some((p) => /crashed/.test(p.label)),
    JSON.stringify(desk.current.scene.overlay.parts.map((p) => p.label)),
  );
  await shot("crash-list");
  await desk.press("close:" + left.address);
  await page.waitForFunction(() => !window.frame.scene.areas.length);
  assert.equal(
    await worker().evaluate(
      (address) => globalThis.testHost.entries.has(address),
      probeAddress,
    ),
    false,
  );
  // It can be opened again.
  await openProbe(desk);
  await page.waitForFunction(() => window.frame.scene.areas.length === 1);
  // Nothing else has gone wrong on the way.
  assert.deepEqual(desk.failures, ["Error: The probe broke"]);
});

test("messages wait in order and can be changed, removed, let go or sent now", {
  timeout: 180000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  await desk.login();
  const other = await room(t, "#chat", { server: desk.server, as: desk });
  await other.refresh();
  const chat = await newChat(desk);
  const { id } = (await chat.history()).chat;
  await other.call("/server/session", "chat.list");
  const there = conversation(other, "/server/codex/" + id);
  const texts = async () =>
    (await there.history()).queue.map(({ text }) => text);
  const say = (name) => "chat-fixture: " + name;

  await chat.hold();
  const ids = {};
  for (const name of ["one", "two", "three", "four"]) {
    const ack = await chat.send(say(name), { key: "key-" + name });
    assert.equal(ack.status, "queued");
    ids[name] = ack.id;
  }
  // Asking again after a lost answer neither sends nor queues it twice.
  assert.deepEqual(await chat.send(say("two"), { key: "key-two" }), {
    status: "queued",
    id: ids.two,
  });
  assert.deepEqual(await texts(), ["one", "two", "three", "four"].map(say));
  // One screen has it open, so the other one cannot take it or send it.
  const open = await chat.ask("chat.queue.open", { id: ids.two });
  assert.deepEqual(open, {
    status: "editing",
    id: ids.two,
    prompt: say("two"),
  });
  assert.equal((await there.history()).queue[1].editing, true);
  for (const type of ["chat.queue.open", "chat.queue.now"])
    assert.equal((await there.ask(type, { id: ids.two })).status, "busy");
  const words = say("two,\nin other words");
  const change = { id: ids.two, prompt: words };
  assert.equal((await there.ask("chat.queue.change", change)).status, "gone");
  assert.equal((await chat.ask("chat.queue.change", change)).status, "changed");
  assert.equal(
    (await there.ask("chat.queue.remove", { id: ids.three })).status,
    "removed",
  );
  assert.equal(
    (await chat.ask("chat.queue.remove", { id: ids.three })).status,
    "gone",
  );
  assert.deepEqual(await texts(), [
    say("one"),
    say("two, in other words"),
    say("four"),
  ]);

  // A stop really stops. What waits stays until the user lets it go.
  await chat.stop();
  const stopped = await chat.status("stopped");
  assert.deepEqual(
    stopped.queue.map(({ held }) => held),
    ["stopped", "stopped", "stopped"],
  );
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal((await chat.history()).chat.status, "stopped");
  // Something new is meant to go, and goes at once.
  assert.equal((await chat.send(say("new"))).status, "accepted");
  await chat.status("completed");
  assert.equal((await chat.history()).queue.length, 3);
  assert.equal((await there.ask("chat.queue.resume")).status, "resumed");
  await chat.until(
    ({ queue, chat }) => !queue.length && chat.status === "completed",
    "The queue is empty",
  );
  assert.deepEqual(await chat.prompts(), [
    "stop-fixture: talk",
    say("new"),
    say("one"),
    words,
    say("four"),
  ]);

  // "Send now" ends the turn, goes next, and the others follow in order.
  const running = await chat.hold();
  const last = [];
  for (const name of ["five", "six", "seven"])
    last.push((await chat.send(say(name))).id);
  assert.equal(
    (await there.ask("chat.queue.now", { id: last[2] })).status,
    "next",
  );
  const all = await chat.until(
    ({ queue, chat }) => !queue.length && chat.status === "completed",
    "Everything went out",
  );
  assert.equal(
    all.messages.find((m) => m.status === "stopped")?.status,
    "stopped",
  );
  assert.deepEqual((await chat.prompts()).slice(-4), [
    "stop-fixture: talk",
    say("seven"),
    say("five"),
    say("six"),
  ]);
  assert.equal(
    (await chat.ask("chat.stop", { request: running })).status,
    "ended",
  );

  // Any number can wait.
  await chat.hold();
  for (let n = 0; n < 12; n++)
    assert.equal((await chat.send(say("n" + n))).status, "queued");
  assert.equal((await chat.history()).queue.length, 12);
  // They stand on the floor of the chat and in the list of agents, where a number
  // is easier to read than so many of them.
  await openAgent(desk, id);
  const queued = (count, held) =>
    floorOf(
      desk,
      "/apps/chat",
      ({ queued }) => queued?.count === count && queued.held === held,
      `${count} wait`,
    );
  await queued(12, false);
  await desk.press("menu:agents");
  await desk.page.waitForFunction(() =>
    window.frame.scene.overlay.parts.some(({ label }) => label === "12"),
  );
  await desk.refresh();
  await desk.press("menu:agents");

  // Another login can do none of this, even when it knows the address.
  const stranger = await room(t, "#chat", { server: desk.server });
  await stranger.login();
  const theirs = conversation(stranger, "/server/codex/" + id);
  const item = (await chat.history()).queue[0].id;
  for (const [type, payload] of [
    ["chat.stop", { request: (await chat.history()).chat.request }],
    ["chat.queue.open", { id: item }],
    ["chat.queue.change", { id: item, prompt: "x" }],
    ["chat.queue.remove", { id: item }],
    ["chat.queue.now", { id: item }],
    ["chat.queue.resume", {}],
  ])
    await assert.rejects(theirs.ask(type, payload), type);
  assert.equal((await chat.history()).queue.length, 12);
  assert.equal((await chat.history()).chat.status, "streaming");
  await chat.ask("chat.delete");
  assert.deepEqual(desk.failures, []);
  assert.deepEqual(other.failures, []);
});

test("waiting messages survive a failed turn, a reload and a restart, and none is sent on its own", {
  timeout: 180000,
}, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "aos-queue-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  let server;
  t.after(async () => server?.close());
  async function start() {
    const code = server?.code;
    await server?.close();
    server = await startAppServer(undefined, {
      state,
      code,
      chatFixture: true,
    });
    const desk = await room(t, "#chat", { server });
    await desk.login();
    return desk;
  }
  const a = await start();
  const chat = await newChat(a);
  const { id } = (await chat.history()).chat;
  await chat.hold();
  // The provider ends this turn with a failure while two messages wait.
  assert.equal((await chat.send("fail-session")).status, "queued");
  assert.equal((await chat.send("chat-fixture: later")).status, "queued");
  await chat.ask("chat.queue.now", { id: (await chat.history()).queue[0].id });
  const failed = await chat.status("failed");
  assert.deepEqual(
    failed.queue.map(({ text, held }) => [text, held]),
    [["chat-fixture: later", "failed"]],
  );
  await a.page.reload();
  await a.refresh();
  await a.call("/server/session", "chat.list");
  assert.equal((await chat.history()).queue.length, 1);
  await chat.hold();
  assert.equal((await chat.send("chat-fixture: last")).status, "queued");

  const b = await start();
  await b.call("/server/session", "chat.list");
  const again = conversation(b, "/server/codex/" + id);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const page = await again.history();
  assert.equal(page.chat.status, "interrupted");
  assert.deepEqual(
    page.queue.map(({ text, held }) => [text, held]),
    [
      ["chat-fixture: later", "restarted"],
      ["chat-fixture: last", "restarted"],
    ],
  );
  // They wait for the user, in front of the button that lets them go.
  const news = await floorNews(b);
  await openAgent(b, id);
  const { waits } = await floorOf(
    b,
    "/apps/chat",
    ({ waits }) => waits.length,
    "held messages",
  );
  assert.equal(waits[0].id, "queue:" + id);
  assert.equal(waits[0].row, 2);
  // It is on the right half of the panel.
  assert.ok(waits[0].column >= 5 && waits[0].column <= 8, String(waits[0]));
  await b.page.waitForFunction(() =>
    window.frame.scene.controls.some((c) => c.action === "continue"),
  );
  await b.refresh();
  await b.press("continue");
  await again.until(
    ({ queue, chat }) => !queue.length && chat.status === "completed",
    "Both went out",
  );
  await floorOf(b, "/apps/chat", ({ waits }) => !waits.length, "none held");
  assert.deepEqual(
    (await news()).flatMap(({ answer }) => answer ?? []),
    [{ id: "queue:" + id, no: false }],
  );
  const prompts = await again.prompts();
  for (const name of ["later", "last"])
    assert.equal(
      prompts.filter((text) => text === "chat-fixture: " + name).length,
      1,
    );
});

test("the input line queues while an agent works, and its keys stop a turn or send at once", {
  timeout: 300000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  const { page, press } = desk;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await desk.login();
  const chat = conversation(desk, await startChat(desk));
  const field = shellEditor(desk);
  const shows = async (pattern, there = true) => {
    await page.waitForFunction(
      ([source, there]) =>
        window.frame.scene.controls.some((c) =>
          new RegExp(source).test(c.action),
        ) === there,
      [pattern.source, there],
      { timeout: 25000 },
    );
    await desk.refresh();
  };
  const type = async (text, key = "Enter") => {
    await field.fill(text);
    await field.press(key);
    // The line is empty again as soon as the server has the message.
    await field.wait("");
  };
  // The screen can still show the Stop of a turn before.
  const talk = async () => {
    await type("stop-fixture: talk");
    const page = await chat.until(
      ({ chat }) => chat.status === "streaming",
      "It works",
    );
    const turn = page.chat.request.replace(/\W/g, "").slice(-20);
    await shows(new RegExp(`^stop:.*${turn}$`));
  };
  await talk();
  // Nobody has to wait for the line. The next message can follow at once, and
  // Enter twice does not send twice.
  await field.fill("chat-fixture: first");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText("chat-fixture: second\nwith another line");
  await page.keyboard.press("Enter");
  await field.wait("");
  await shows(/^now:/);
  const waiting = () =>
    desk.current.scene.controls
      .filter((c) => c.action.startsWith("now:"))
      .map((c) => c.action.slice(4));
  await chat.until(({ queue }) => queue.length === 2, "Two wait");
  await page.waitForFunction(
    () =>
      window.frame.scene.controls.filter((c) => c.action.startsWith("now:"))
        .length === 2,
  );
  await desk.refresh();
  const [first, second] = waiting();

  // The draft of the conversation stays while a waiting message is changed.
  await field.fill("an unsent draft");
  await press("edit:" + second);
  await shows(/^keep$/);
  await field.wait("chat-fixture: second\nwith another line");
  await field.fill("chat-fixture: second, changed");
  await field.press("Enter");
  await shows(/^keep$/, false);
  assert.equal(await field.inputValue(), "an unsent draft");
  assert.equal(
    (await chat.history()).queue[1].text,
    "chat-fixture: second, changed",
  );
  await press("edit:" + first);
  await shows(/^keep$/);
  await press("keep");
  await shows(/^keep$/, false);
  assert.ok(!(await chat.history()).queue.some((item) => item.editing));

  // An assistant can name what waits and what it may press.
  const text = await waitForScreen(desk, /message that waits/);
  assert.match(text, /button "Send waiting message 1 now"/);
  assert.match(text, /button "Edit waiting message 2"/);
  assert.match(text, /button "Remove waiting message 2"/);
  assert.match(text, /2 messages go next/);

  await field.press("Control+.");
  await chat.status("stopped");
  await shows(/^stop:/, false);
  await shows(/^continue$/);
  assert.equal((await chat.history()).queue.length, 2);
  await press("continue");
  await chat.until(({ queue }) => !queue.length, "Both went out");
  await chat.status("completed");

  // With text in the line, Ctrl and Enter end the turn and send it next.
  await talk();
  await type("chat-fixture: waits");
  await shows(/^now:/);
  await type("chat-fixture: at once", "Control+Enter");
  await chat.until(
    ({ queue, chat }) => !queue.length && chat.status === "completed",
    "All sent",
  );
  assert.deepEqual((await chat.prompts()).slice(-3), [
    "stop-fixture: talk",
    "chat-fixture: at once",
    "chat-fixture: waits",
  ]);

  // The control in the input line does the same as the key.
  await talk();
  const stop = desk.current.scene.controls.find((c) =>
    c.action.startsWith("stop:"),
  );
  assert.equal(stop.tip, "Stop");
  await page.mouse.click(stop.x + stop.width / 2, stop.y + stop.height / 2);
  await chat.status("stopped");
  await shows(/^stop:/, false);

  // The key means the same while the screen does not know yet what runs.
  await type("stop-fixture: talk");
  await type("chat-fixture: right away", "Control+Enter");
  await chat.until(
    ({ queue, chat }) => !queue.length && chat.status === "completed",
    "Sent",
  );
  assert.deepEqual(desk.failures, []);
});

test("a server without a chat bundle grants no chat actions", async (t) => {
  const desk = await room(t, "#chat");
  await desk.login();
  assert.equal(desk.current.selected, null);
  assert.equal(shellEditor(desk).isVisible(), false);
  await assert.rejects(desk.call("/server/session", "chat.list"));
});

test("the projected chat scrollbar, transcript and wheel own their gestures", {
  timeout: 60000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  const { page, press, next } = desk;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  await press("menu:agents");
  await press("viewpoint:area");
  const address = await startChat(desk);
  const field = shellEditor(desk);
  await field.fill(
    "chat-fixture: " +
      Array.from({ length: 34 }, (_, i) => "Test line " + i).join("\n"),
  );
  await field.press("Enter");
  await waitForSelection(desk, "completed");
  await desk.refresh();
  const scene = () => desk.current.scene;
  const track = () => scene().controls.find((c) => c.action === "scrollbar");
  const value = () => track().scroll.position;
  const { view } = scene();
  assert.ok(track().slope > 0);
  const {
    x,
    y,
    width,
    height,
    scroll: { thumb, max },
  } = track();
  assert.equal(value(), max);
  const cx = x + width / 2;
  const grab = thumb * 0.7;
  await page.mouse.move(cx, y + height - thumb + grab);
  await page.mouse.down();
  await page.mouse.move(cx, y + (height - thumb) / 2 + grab);
  await next("screen.scroll");
  assert.ok(Math.abs(value() - max / 2) < 1);
  // Keep the grab even over the bare grid. No release click or camera drag.
  await page.mouse.move(12, y - 30);
  await next("screen.scroll");
  assert.equal(value(), 0);
  await page.mouse.up();
  const body = center(scene(), "transcript");
  await page.mouse.move(body.x, body.y);
  await page.mouse.wheel(0, track().scroll.step * 3);
  await next("screen.scroll");
  assert.ok(Math.abs(value() - 3) < 0.2);
  await page.mouse.click(cx, y + height - thumb / 2);
  await next("screen.scroll");
  assert.ok(value() > max - 1);
  await page.mouse.move(body.x, body.y);
  await page.mouse.down();
  await page.mouse.move(body.x, body.y + track().scroll.step * 5);
  await next("screen.scroll");
  await page.mouse.up();
  assert.ok(Math.abs(value() - (max - 5)) < 1);
  const saved = value();
  assert.ok(scene().controls.some((c) => c.action === "latest"));
  assert.ok(
    !scene().controls.some((c) => ["earlier", "later"].includes(c.action)),
  );
  await press("chats");
  assert.equal(track(), undefined);
  await press("open:" + chatId(address));
  assert.equal(value(), saved);
  assert.deepEqual(scene().view, view);
  await press("latest");
  assert.equal(value(), max);
  assert.ok(!scene().controls.some((c) => c.action === "latest"));

  // The same captured control owns touch input. After cancellation the
  // next gesture on free space belongs to the camera again.
  const touch = await page.context().newCDPSession(page);
  const event = (type, touchPoints) =>
    touch.send("Input.dispatchTouchEvent", { type, touchPoints });
  await event("touchStart", [body]);
  await event("touchMove", [
    { x: body.x, y: body.y + track().scroll.step * 4 },
  ]);
  await next("screen.scroll");
  assert.ok(Math.abs(value() - (max - 4)) < 1);
  await event("touchCancel", []);
  assert.deepEqual(scene().view, view);
  await page.mouse.move(26, 270);
  await page.mouse.down();
  await page.mouse.move(86, 285);
  await page.mouse.up();
  await next("screen.navigate");
  assert.notDeepEqual(scene().view, view);
  assert.deepEqual(desk.failures, []);
});

test("chat scrolls the session list and loads public history across control frames", {
  timeout: 90000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  await desk.login();
  const address = await startChat(desk);
  const { call, press, page } = desk;
  for (let i = 0; i < 4; i++) {
    const prompt = "chat-fixture: " + i + " " + "plan ".repeat(1600);
    const ack = await call(address, "chat.send", { prompt });
    assert.equal(ack.status, "accepted");
    let result;
    for (let n = 0; n < 40; n++) {
      result = await call(address, "chat.poll", { request: ack.request });
      if (result.status === "completed") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(result.status, "completed");
  }
  const last = await call(address, "chat.history");
  assert.ok(last.before > 0);
  const first = await call(address, "chat.history", { before: last.before });
  assert.equal(first.before, 0);
  assert.equal(first.messages.length + last.messages.length, 8);
  assert.match(first.messages[0].prompt, /^chat-fixture: 0/);
  for (let i = 0; i < 14; i++)
    await call("/server/codex", "chat.create", {
      model: "gpt-6.1-sol",
      effort: "high",
    });
  await press("chats");
  const open = "open:" + chatId(address);
  assert.ok(!desk.current.scene.controls.some((c) => c.action === open));
  const row = desk.current.scene.controls.find((c) =>
    c.action.startsWith("open:"),
  );
  await page.mouse.move(row.x + row.width / 2, row.y + row.height / 2);
  await page.mouse.wheel(0, 800);
  await desk.next("screen.scroll");
  await press(open);
  assert.equal(desk.current.selected.turns, 4);
  const track = desk.current.scene.controls.find(
    (c) => c.action === "scrollbar",
  );
  assert.ok(track.scroll.max > 600, String(track.scroll.max));
  assert.equal(track.scroll.position, track.scroll.max);
  assert.deepEqual(desk.failures, []);
});

test("stack headers scroll and pick sessions independently of the transcript and camera", {
  timeout: 90000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  const { page, press, call, next } = desk;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  for (let i = 0; i < 5; i++)
    await call("/server/codex", "chat.create", {
      model: "gpt-6.1-sol",
      effort: "high",
    });
  const scene = () => desk.current.scene;
  const rows = () =>
    scene().controls.filter((c) => c.scroll?.id.startsWith("stack:"));
  await press("new");
  await press("chats");
  await press(
    scene().controls.find((c) => c.action.startsWith("open:")).action,
  );
  const field = shellEditor(desk);
  await field.fill("unsent draft");
  await press("menu:agents");
  await press("viewpoint:area");
  const address = desk.current.selected.address;
  const camera = scene().view;
  const first = rows();
  assert.equal(first.length, 3);
  assert.equal(first[2].action, "front:" + chatId(address));
  for (const [i, row] of first.entries()) {
    assert.equal(row.height, first[2].height);
    assert.ok(row.tip.endsWith("Ready"));
    assert.equal(row.scroll.max, 2);
    if (i) assert.ok(row.y > first[i - 1].y);
  }
  // Sample the title and status ink inside each projected row. Exclude
  // the border, status dot and grid so an empty plane cannot pass.
  const frame = await page.screenshot();
  const ink = await page.evaluate(
    async ([data, headers]) => {
      const bitmap = await createImageBitmap(
        new Blob([data], { type: "image/png" }),
      );
      const { width, height } = bitmap;
      const ctx = new OffscreenCanvas(width, height).getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      const rgba = ctx.getImageData(0, 0, width, height).data;
      return headers.map((row) => {
        function bright(left, right) {
          let n = 0;
          for (
            let x = Math.ceil(row.x + row.width * left);
            x < row.x + row.width * right;
            x++
          ) {
            const top = row.y + (x - row.x - row.width / 2) * row.slope;
            for (
              let y = Math.ceil(top + row.height * 0.2);
              y < top + row.height * 0.8;
              y++
            )
              if (rgba[4 * (y * width + x) + 1] > 120) n++;
          }
          return n;
        }
        return [bright(0.08, 0.42), bright(0.84, 0.98)];
      });
    },
    [new Uint8Array(frame), first],
  );
  for (const [title, status] of ink)
    assert.ok(title > 20 && status > 10, JSON.stringify(ink));
  const pointer = center(scene(), first[0].action);
  await page.mouse.move(pointer.x, pointer.y);
  await page.mouse.wheel(0, 600);
  await next("screen.scroll");
  assert.equal(rows()[0].scroll.position, 2);
  assert.ok(!rows().some((c) => c.action === first[0].action));
  assert.equal(desk.current.selected.address, address);
  assert.deepEqual(scene().view, camera);
  await page.mouse.down();
  await page.mouse.move(pointer.x, pointer.y + first[0].height * 4);
  await page.mouse.up();
  await next("screen.scroll");
  assert.equal(rows()[0].scroll.position, 0);
  assert.equal(desk.current.selected.address, address);
  await press(first[1].action);
  assert.equal(
    "open:" + chatId(desk.current.selected.address),
    first[1].action,
  );
  assert.equal(await field.inputValue(), "");
  assert.deepEqual(scene().view, camera);
  await press("open:" + chatId(address));
  assert.equal(await field.inputValue(), "unsent draft");
  await press("menu:agents");
  await press("viewpoint:chat");
  await page.setViewportSize({ width: 390, height: 800 });
  await next("screen.layout");
  assert.equal(rows().length, 2);
  const rail = ["chats", "history", "new"].map((action) =>
    center(scene(), action),
  );
  const slope = rows().at(-1).slope;
  assert.ok(
    Math.abs(rail[2].y - rail[0].y - (rail[2].x - rail[0].x) * slope) < 0.01,
  );
  assert.ok(rail[1].x > rail[0].x);
  assert.ok(
    rows()[0].y > 0 && rows().at(-1).y + rows().at(-1).height < rail[0].y,
  );
  const back = rows()[0].action;
  await press(back);
  assert.equal("open:" + chatId(desk.current.selected.address), back);
  assert.deepEqual(desk.failures, []);
});

test("tool activity expands inline and survives reopening the session", {
  timeout: 60000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  const { page, press, call } = desk;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  const address = await startChat(desk);
  const field = shellEditor(desk);
  await field.fill("chat-fixture: tools");
  await field.press("Enter");
  await waitForSelection(desk, "completed");
  await desk.refresh();
  const { messages } = await call(address, "chat.history");
  const calls = messages[1].tools;
  assert.deepEqual(
    calls.map((c) => c.name),
    ["aos_discover", "aos_update_work"],
  );
  for (const tool of calls) {
    assert.deepEqual(Object.keys(tool).sort(), [
      "elapsedMs",
      "kind",
      "name",
      "status",
      "text",
    ]);
    assert.equal(tool.status, "completed");
    assert.ok(tool.elapsedMs >= 0);
  }
  const height = () =>
    desk.current.scene.controls.find((c) => c.action === "transcript").hover[1]
      .height;
  const closed = height();
  await press("tools:1");
  assert.ok(height() > closed);
  await press("tools:1");
  assert.equal(height(), closed);
  await press("chats");
  await press("open:" + chatId(address));
  await press("tools:1");
  assert.ok(height() > closed);
  assert.deepEqual(desk.failures, []);
});

// IPP refuses a whole animation for one property that it cannot drive, and the
// page then stops. So this runs with motion, unlike the test above.
test("expanders move, turn around halfway and leave the page as it was", {
  timeout: 140000,
}, async (t) => {
  const desk = await room(t, "#app/chat", { chatFixture: true });
  const { page, press } = desk;
  await desk.login();
  await startChat(desk);
  const field = shellEditor(desk);
  await field.fill("chat-fixture: tools");
  await field.press("Enter");
  await waitForSelection(desk, "completed");
  await desk.refresh();
  const { x, y, width, height } = desk.current.scene.controls.find(
    (c) => c.action === "transcript",
  );
  const clip = { x: x + 8, y: y + 4, width: width - 16, height: height - 8 };
  // The part of the picture that is not the same as in `before`.
  const changed = async (before) => {
    const now = (await page.screenshot({ clip })).toString("base64");
    if (!before) return now;
    return page.evaluate(
      async (pictures) => {
        const [a, b] = await Promise.all(
          pictures.map(async (data) => {
            const image = new Image();
            image.src = "data:image/png;base64," + data;
            await image.decode();
            const canvas = document.createElement("canvas");
            canvas.width = image.width;
            canvas.height = image.height;
            const context = canvas.getContext("2d");
            context.drawImage(image, 0, 0);
            return context.getImageData(0, 0, image.width, image.height).data;
          }),
        );
        let count = 0;
        for (let i = 0; i < a.length; i += 4)
          if (Math.abs(a[i + 1] - b[i + 1]) > 40) count++;
        return count / (a.length / 4);
      },
      [before, now],
    );
  };
  const away = async () => {
    await page.mouse.move(8, 340);
    // Until the clip has gone and the pointer's light has faded.
    await page.waitForTimeout(3500);
    await desk.refresh();
  };
  await away();
  const closed = await changed();
  // A busy machine draws the last frames later, but it has to get there.
  const looks = async (test, message) => {
    let part;
    for (let n = 0; n < 12; n++) {
      part = await changed(closed);
      if (test(part)) return;
      await page.waitForTimeout(1000);
    }
    assert.fail(`${message}: ${part} of the picture differs`);
  };
  const opened = (part) => part > 0.004;
  const same = (part) => part < 0.001;
  for (const action of ["tools:1", "details"]) {
    await press(action);
    await away();
    await looks(opened, action + " opens");
    await press(action);
    await away();
    await looks(same, action + " closes");
  }
  // Three quick presses end up open, wherever each one catches the page.
  for (let i = 0; i < 3; i++) await press("tools:1");
  await away();
  await looks(opened, "three presses open it");
  await press("tools:1");
  await away();
  await looks(same, "the page is as it was");
  assert.deepEqual(desk.failures, []);
});

// The tip of a button lies over it when the pointer comes in low. It is no part
// of the button, so the light must not start again when it appears.
test("a Shell button lights up once, also under its own tip", {
  timeout: 90000,
}, async (t) => {
  const desk = await room(t, "#app/chat", { chatFixture: true });
  const { page } = desk;
  await desk.login();
  await startChat(desk);
  // A small picture is drawn often enough to see every step.
  await page.setViewportSize({ width: 700, height: 300 });
  await page.waitForTimeout(2500);
  await desk.refresh();
  const button = desk.current.scene.controls.find(
    (c) => c.inputAction === "submit",
  );
  // The left end of the button, which the tip leaves free.
  const clip = { x: button.x + 9, y: button.y + 10, width: 9, height: 24 };
  const light = async () => {
    const data = (await page.screenshot({ clip })).toString("base64");
    return page.evaluate(async (data) => {
      const image = new Image();
      image.src = "data:image/png;base64," + data;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      const all = context.getImageData(0, 0, image.width, image.height).data;
      let sum = 0;
      for (let i = 1; i < all.length; i += 4) sum += all[i];
      return sum / (all.length / 4);
    }, data);
  };
  await page.mouse.move(8, 200);
  await page.waitForTimeout(1000);
  const dark = await light();
  await page.mouse.move(
    button.x + button.width / 2,
    button.y + button.height * 0.85,
  );
  const seen = [];
  const hinted = () => page.evaluate(() => !!window.frame.scene.overlay.hint);
  for (let until = Infinity; performance.now() < until; ) {
    seen.push(await light());
    if (until === Infinity && (await hinted()))
      until = performance.now() + 1200;
  }
  t.diagnostic(`${dark.toFixed(0)}: ${seen.map((n) => n.toFixed(0))}`);
  const lit = seen.at(-1);
  assert.ok(lit > dark + 8, "the button lights up");
  const first = seen.findIndex((n) => n > (dark + lit) / 2);
  assert.ok(
    seen.slice(first).every((n) => n > (dark + lit) / 2),
    "the light stays on",
  );
  assert.deepEqual(desk.failures, []);
});

test("Access Control restores independent grants past an unavailable role and shows narrowed delegation", {
  timeout: 120000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  await desk.login();
  const auth = (op, args = {}) => desk.call("/local/_auth", "auth." + op, args);
  const read = () => auth("access.read", { host: "/local" });
  const change = (op, args) => operatorChange(desk, "/local", { op, ...args });
  const build = JSON.parse(
    await compileUI("browser", "scripts/js/ipp-access-fixture"),
  );
  const spawn = () =>
    desk.worker().evaluate(async (build) => {
      const host = globalThis.testHost;
      const address = "/apps/restore-test";
      const previous = host.entries.get(address);
      if (previous) await host.stop(previous);
      const { access } = host.entries.get("/apps/chat").options;
      const entry = await host.spawn(address, build, { access });
      host.auth.access.restore();
      return entry.actor;
    }, build);
  const first = await spawn();
  const target = (await read()).targets.find(
    (t) => t.address === "/apps/notifications",
  );
  const create = (name) =>
    change("create", { name, target: target.id, actions: ["health"] });
  await create("inactive");
  await create("survivor");
  const { roles } = await read();
  const role = roles.find((r) => r.name === "survivor").id;
  await change("assign", { role, subject: first.id });
  const root = async () =>
    (await read()).assignments.find((b) => b.role === role);
  const original = await root();
  await assert.rejects(
    auth("roles.revoke", { binding: original.id }),
    /Access Control/,
  );
  const inactive = {
    role: roles.find((r) => r.name === "inactive").id,
    revision: 1,
  };
  const preview = await auth("roles.preview-invalidation", inactive);
  assert.equal(preview.total, 0);
  await auth("roles.invalidate", {
    ...inactive,
    expectedPolicyVersion: preview.policyVersion,
  });
  await assert.rejects(create("inactive"), /unique role name/);
  const next = await spawn();
  assert.notEqual(next.id, first.id);
  assert.ok((await read()).unavailableRoles.includes("inactive"));
  const restored = await root();
  assert.equal(restored.subject, next.id);
  await change("revoke", { binding: restored.id });
  const worker = await spawn();
  assert.equal(await root(), undefined);

  // The driver can issue an unmanaged delegation. The operator should see
  // both the original definition and the actions still usable by this worker.
  const publish = (expectedRevision, actions) =>
    auth("roles.publish", {
      name: "branch",
      expectedRevision,
      permissions: actions.map((action) => ({
        action,
        resourceType: target.resource.resourceType,
      })),
    });
  const branch = await publish(0, ["health", "get-state"]);
  await auth("roles.activate", { role: branch.id, revision: 1 });
  const parent = await auth("roles.assign", {
    role: branch.id,
    expectedRevision: 1,
    subject: (await auth("identity")).subject,
    scope: { kind: "resource", id: target.resource.id, descendants: false },
    delegable: true,
  });
  const child = await auth("delegate", {
    binding: parent.id,
    to: worker,
    resource: target.resource.id,
    actions: ["health", "get-state"],
  });
  await publish(1, ["health"]);
  await auth("roles.migrate", {
    binding: parent.id,
    expectedRevision: 1,
    revision: 2,
  });
  const displayed = (await read()).assignments.find((b) => b.id === child.id);
  assert.deepEqual(displayed.pinned.actions, ["health", "get-state"]);
  assert.deepEqual(displayed.effectiveActions, ["health"]);
  await desk.page.keyboard.press("a");
  const dialog = desk.page.getByRole("dialog", { name: "Access control" });
  await dialog.getByRole("button", { name: "Roles", exact: true }).click();
  await dialog
    .getByText("inactive is unavailable. Its name remains reserved.")
    .waitFor();
  await dialog
    .getByRole("button", { name: "Assignments", exact: true })
    .click();
  await dialog.locator(`[data-id="${worker.id}"]`).click();
  const grant = dialog
    .locator(".grant")
    .filter({ hasText: "branch" })
    .filter({ hasText: "delegated" });
  await grant.getByRole("button", { expanded: false }).click();
  await grant.getByText("Pinned actions · health, get-state").waitFor();
  assert.deepEqual(await grant.locator(".effect code").allTextContents(), [
    "health",
  ]);
  assert.deepEqual(desk.failures, []);
});

// Only an IPP that can prove that nothing covers a World has this connection.
const provesVisibility = (
  await readFile("work/ipp-app/browser/ipp/worker.js", "utf8")
).includes("connectTrusted");

test("Access control in IPP takes only the user's own input", {
  skip: !provesVisibility && "this IPP cannot protect a World",
  timeout: 110000,
}, async (t) => {
  const desk = await room(t, "?approvals=ipp#chat", {
    chatFixture: true,
    prepare: exposeAccessWorld,
  });
  await desk.login();
  await verifyAccessWorld(desk);
});

test("an IPP that cannot protect Access control leaves it to the page", {
  timeout: 110000,
}, async (t) => {
  const desk = await room(t, "?approvals=ipp#chat", {
    chatFixture: true,
    // As if the check were missing, whatever this IPP can do.
    prepare: (page) =>
      page.route("**/ipp/worker.js", async (route) => {
        const response = await route.fetch();
        const body = await response.text();
        await route.fulfill({
          response,
          body: body.replaceAll("connectTrusted", "connectNone"),
        });
      }),
  });
  await desk.login();
  await desk.page.keyboard.press("a");
  const dialog = desk.page.getByRole("dialog", { name: "Access control" });
  await dialog.getByText("No pending requests").waitFor();
  await desk.page.keyboard.press("Escape");
  await verifyReview(desk);
  assert.deepEqual(desk.failures, []);
});

test("access center assigns and revokes scoped roles through isolated operator input", {
  timeout: 120000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  await desk.login();
  await verifyAccess(desk);
});

test("chat compares sessions and code without redirecting drafts, and finds closed views by keyboard", {
  timeout: 130000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  const { page, press, next, call } = desk;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  const first = await startChat(desk);
  const scene = () => desk.current.scene;
  const field = shellEditor(desk);
  const original = scene().controls.find((c) => c.editor);
  await field.fill("first draft");
  const second = await startChat(desk);
  const stale = await call("/apps/chat", "app.input", {
    instance: scene().overlay.active,
    key: original.editor.key,
    action: "send",
    text: "misrouted",
  });
  assert.equal(stale.submitted, false);
  assert.deepEqual((await call(second, "chat.history")).messages, []);
  await field.fill("chat-fixture: markdown");
  await field.press("Enter");
  await next("screen.input");
  await waitForSelection(desk, "completed");
  await field.fill("second draft");
  const view = scene().view;
  await press("history");
  await press("beside:" + chatId(first));
  assert.equal(scene().areas[0].width, 19);
  assert.equal(desk.current.selected.address, second);
  assert.equal(await field.inputValue(), "second draft");
  assert.deepEqual(scene().view, view);
  await press("menu:agents");
  await press("viewpoint:compare");
  assert.ok(
    center(scene(), "front:" + chatId(first)).x >
      center(scene(), "front:" + chatId(second)).x,
  );
  await press("return");
  assert.equal(scene().areas[0].width, 10);
  await press("menu:agents");
  await press("viewpoint:chat");
  await page.setViewportSize({ width: 390, height: 800 });
  await next("screen.layout");
  await press("history");
  await press("artifact:0");
  assert.equal(await field.isVisible(), false);
  assert.ok(center(scene(), "other:transcript"));
  await press("switch");
  assert.equal(await field.inputValue(), "second draft");
  await press("switch");
  await press("return");
  await press("close");
  assert.equal(desk.current.selected.address, first);
  assert.equal(await field.inputValue(), "first draft");
  assert.ok(
    !scene().controls.some((c) => c.action === "open:" + chatId(second)),
  );
  await page.keyboard.press("Control+k");
  await next("screen.key");
  assert.equal(field.bounds().editor.placeholder, "Search chats");
  const pickerView = scene().view;
  await page.keyboard.press("ArrowDown");
  await next("screen.key");
  assert.deepEqual(scene().view, pickerView);
  await page.keyboard.insertText("markdown");
  await field.wait("markdown");
  await page.keyboard.press("Enter");
  await next("screen.input");
  assert.equal(desk.current.selected.address, second);
  assert.equal(await field.inputValue(), "second draft");
  assert.deepEqual(desk.failures, []);
});

test("attention stays with the application through activation and cannot delegate arbitrary server calls", {
  timeout: 90000,
}, async (t) => {
  const desk = await room(t, "#chat", { chatFixture: true });
  const { page, call, worker } = desk;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  await startChat(desk);
  const instance = desk.current.scene.overlay.active;
  const fromApp = (to, action, payload) =>
    worker().evaluate(
      ([to, action, payload]) => {
        const host = globalThis.testHost;
        return host.rpc(host.entries.get("/apps/chat"), to, action, payload);
      },
      [to, action, payload],
    );
  for (const [path, action] of [
    ["session", "voice.offer"],
    ["codex/*", "chat.history"],
    ["codex/123/more", "chat.poll"],
    ["codex", "chat.delete"],
  ])
    await assert.rejects(
      fromApp("/local/services", "app.call", { path, action, data: {} }),
      /route denied/,
    );
  const shell = "/world/shell";
  await assert.rejects(
    fromApp(shell, "shell.attention", { instance, active: true }),
    /PermissionDenied/,
  );
  await worker().evaluate(async () => {
    const host = globalThis.testHost;
    const chat = host.entries.get("/apps/chat");
    await host.rpc(chat, chat.options.access, "access.request", {
      role: "shell-attention",
      purpose: "Show one dot on this window.",
      reason: "A result can be ready while another window is in front.",
    });
  });
  const shield = await accessShield(page, 1);
  await page.mouse.click(shield.x, shield.y);
  const dialog = page.getByRole("dialog", { name: "Access control" });
  await dialog.getByText("shell.attention", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Approve" }).click();
  await dialog.getByText("Request approved.").waitFor();
  await page.keyboard.press("Escape");
  await desk.next("screen.snapshot");
  await assert.rejects(
    fromApp(shell, "shell.attention", { instance: "/world/999", active: true }),
    /does not own/,
  );
  const attention = async () =>
    (await call(shell, "get-state")).state.attention;
  await call(shell, "shell.activate", { instance: null });
  await fromApp(shell, "shell.attention", { instance, active: true });
  assert.deepEqual(await attention(), [instance]);
  // Looking at the window does not clear it. Its owner does.
  await call(shell, "shell.activate", { instance });
  assert.deepEqual(await attention(), [instance]);
  await fromApp(shell, "shell.attention", { instance, active: false });
  assert.deepEqual(await attention(), []);
  await fromApp(shell, "shell.attention", { instance, active: true });
  const data = await call("/local/_auth", "auth.catalog");
  const role = data.roles.find((r) => r.name === "shell-attention");
  const binding = data.bindings.find((b) => b.role === role.id);
  await operatorChange(desk, "/local", { op: "revoke", binding: binding.id });
  await desk.key("Home");
  assert.deepEqual(await attention(), []);
  assert.deepEqual(desk.failures, []);
});

test("provider history requires a separate login and explicit choice before updating the selected original", {
  timeout: 200000,
}, async (t) => {
  const historyHome = await mkdtemp(join(tmpdir(), "aos-history-"));
  t.after(() => rm(historyHome, { recursive: true, force: true }));
  const id = "00000000-0000-4000-8000-0123456789ab";
  const saved = "Saved answer";
  async function folder(name) {
    const path = join(historyHome, name);
    await mkdir(path, { recursive: true });
    return path;
  }
  const lines = (records) =>
    records.map((record) => JSON.stringify(record) + "\n").join("");
  const codex = await folder(".codex/sessions/2026/12/18");
  const original = join(codex, "rollout-2026-12-18T02-03-04-" + id + ".jsonl");
  const before = lines([
    { type: "session_meta", payload: { id } },
    {
      type: "event_msg",
      payload: { type: "user_message", message: "Prior question" },
    },
    { type: "response_item", payload: { type: "reasoning", text: "hidden" } },
    {
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: id,
        item: {
          type: "AgentMessage",
          phase: "commentary",
          content: [{ type: "Text", text: "hidden" }],
        },
      },
    },
    {
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: id,
        item: {
          type: "AgentMessage",
          phase: "final_answer",
          content: [{ type: "Text", text: saved }],
        },
      },
    },
  ]);
  await writeFile(original, before);
  const claude = join(await folder(".claude/projects/-test"), id + ".jsonl");
  await writeFile(
    claude,
    lines([
      {
        type: "user",
        message: { content: "Improve the history explorer" },
        sessionId: id,
        cwd: "/test",
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: saved }] },
        sessionId: id,
      },
    ]),
  );
  const { DatabaseSync } = await import("node:sqlite");
  const agy = new DatabaseSync(
    join(await folder(".gemini/antigravity-cli"), "conversation_summaries.db"),
  );
  agy.exec(
    "CREATE TABLE conversation_summaries(conversation_id,title,preview,last_modified_time,step_count);CREATE TABLE conversations_fts(conversation_id,user_body,agent_body,user_step_byte_offsets,agent_step_byte_offsets,chunk_index)",
  );
  agy
    .prepare("INSERT INTO conversation_summaries VALUES (?,?,?,?,?)")
    .run(id, "Verify role requests", "Prior question", Date.now(), 2);
  agy
    .prepare("INSERT INTO conversations_fts VALUES (?,?,?,?,?,?)")
    .run(id, "Prior question", saved, "[[0,0]]", "[[1,0]]", 0);
  agy.close();
  const muse = new DatabaseSync(
    join(await folder(".local/share/muse"), "session-index.db"),
  );
  const file = join(
    await folder(".local/share/muse/sessions/2026/12/18/" + id),
    "session.jsonl",
  );
  await writeFile(
    file,
    lines([
      {
        children: [
          { kind: "started", prompt: "Prior question" },
          { kind: "assistant_message_committed", text: saved },
        ].map((event) => ({
          record_json: { payload: { kind: "run", record: { event } } },
        })),
      },
    ]),
  );
  muse.exec(
    "CREATE TABLE sessions(session_id,session_name,title,first_user_prompt,workspace_root,model_id,updated_at_us,session_log_path,prompt_count)",
  );
  muse
    .prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?)")
    .run(
      id,
      "Trace the renderer",
      "",
      "",
      "/test",
      "",
      Date.now() * 1000,
      file,
      1,
    );
  muse.close();
  const state = await mkdtemp(join(tmpdir(), "aos-history-server-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  let server = await startAppServer(undefined, {
    state,
    chatFixture: true,
    historyHome,
  });
  t.after(() => server.close());
  const normal = await room(t, "#chat", { server });
  await normal.page.emulateMedia({ reducedMotion: "reduce" });
  await normal.login();
  assert.ok(!normal.current.scene.controls.some((c) => c.action === "library"));
  await assert.rejects(normal.call("/server/codex", "chat.library"));
  await assert.rejects(
    normal.call("/server/codex", "chat.resume", {
      id,
      mode: "copy",
      model: "gpt-6.2-sol",
      effort: "low",
    }),
  );
  const desk = await room(t, "#chat", {
    server: { ...server, code: server.historyCode },
  });
  const { call, page, press } = desk;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  async function waitFor(action) {
    await page.waitForFunction(
      (a) => window.frame.scene.controls.some((c) => c.action === a),
      action,
    );
    await desk.refresh();
  }
  async function browse(provider) {
    await press("library");
    await press("libraryAgent:" + provider);
    await waitFor("select:" + id);
    await press("select:" + id);
  }
  async function start(mode) {
    await press(mode);
    await waitForOptions(desk);
    assert.ok(
      !desk.current.scene.controls.some((c) => c.action === "pick:provider"),
    );
    await press("create");
    return desk.current.selected.address;
  }
  async function send(address, prompt, writeTo) {
    const ack = await call(address, "chat.send", {
      prompt,
      ...(writeTo && { writeTo }),
    });
    assert.equal(ack.status, "accepted");
    for (let i = 0; i < 150; i++) {
      const reply = await call(address, "chat.poll", { request: ack.request });
      if (reply.status === "completed") return reply.text;
      assert.ok(
        ["running", "accepted", "streaming"].includes(reply.status),
        reply.status,
      );
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    assert.fail("Turn did not finish");
  }
  await browse("codex");
  const copy = await start("copy");
  await assert.rejects(normal.call(copy, "chat.history"));
  await normal.page.close();
  const transcript = await call(copy, "chat.history");
  assert.deepEqual(transcript.messages, [
    { prompt: "Prior question" },
    { status: "completed", text: saved },
  ]);
  assert.equal(transcript.chat.mode, "copy");
  assert.match(await send(copy, "chat-fixture: prior"), /copied context/);
  assert.equal(await readFile(original, "utf8"), before);
  await press("chats");
  await browse("codex");
  const linked = await start("original");
  assert.notEqual(copy, linked);
  assert.equal(await readFile(original, "utf8"), before);
  assert.equal(
    (await call(linked, "chat.send", { prompt: "unconfirmed" })).status,
    "conflict",
  );
  assert.equal(
    (
      await call(linked, "chat.send", {
        prompt: "wrong",
        writeTo: id.replace("ab", "ac"),
      })
    ).status,
    "conflict",
  );
  const editor = shellEditor(desk);
  await editor.fill("chat-fixture: append");
  await editor.press("Enter");
  await waitForSelection(desk, "completed");
  const after = await readFile(original, "utf8");
  assert.ok(after.startsWith(before));
  assert.equal(after.slice(before.length).trim().split("\n").length, 2);
  await writeFile(original, after + "{}\n");
  assert.equal(
    (await call(linked, "chat.send", { prompt: "changed", writeTo: id }))
      .status,
    "conflict",
  );
  assert.equal(await readFile(original, "utf8"), after + "{}\n");
  for (const name of ["agy", "muse"]) {
    const provider = "/server/" + name;
    const library = await call(provider, "chat.library");
    assert.equal(library.items[0].original, false);
    const settings = { id, mode: "copy", model: "default", effort: "default" };
    const { chat } = await call(provider, "chat.resume", settings);
    assert.equal(
      (await call(provider + "/" + chat.id, "chat.history")).messages[1].text,
      saved,
    );
    assert.equal(
      (await call(provider, "chat.resume", { ...settings, mode: "original" }))
        .status,
      "unavailable",
    );
  }
  await press("chats");
  await browse("claude");
  const resumed = await start("original");
  assert.equal((await call(resumed, "chat.history")).messages[1].text, saved);
  await send(resumed, "chat-fixture: append", id);
  assert.match(await readFile(claude, "utf8"), /Claude received/);
  // A stopped turn leaves nothing behind in that file, and each message that
  // waits for it needs the user's word as well.
  const kept = await readFile(claude, "utf8");
  const chat = conversation(desk, resumed);
  await chat.hold("stop-fixture: talk", { writeTo: id });
  assert.equal((await chat.send("unconfirmed")).status, "conflict");
  const waits = await chat.send("chat-fixture: confirmed", { writeTo: id });
  assert.equal(waits.status, "queued");
  await chat.stop();
  await chat.status("stopped");
  assert.equal(await readFile(claude, "utf8"), kept);
  const sendNow = (more) =>
    chat.ask("chat.queue.now", { id: waits.id, ...more });
  assert.equal((await sendNow()).status, "conflict");
  assert.equal((await chat.history()).queue.length, 1);
  assert.equal((await sendNow({ writeTo: id })).status, "next");
  await chat.until(
    ({ queue, chat }) => !queue.length && chat.status === "completed",
    "The confirmed message went out",
  );
  const added = (await readFile(claude, "utf8")).slice(kept.length);
  assert.match(added, /chat-fixture: confirmed/);
  assert.doesNotMatch(added, /stop-fixture/);
  assert.equal(
    (await call("/server/claude", "chat.library", { query: "explorer" })).total,
    1,
  );
  assert.equal(
    (await call("/server/claude", "chat.library", { query: "missing" })).total,
    0,
  );
  // Reacquire only the unchanged journal. A changed original is read-only,
  // even when a caller knows its ID and explicitly supplies writeTo.
  await page.close();
  await server.close();
  server = await startAppServer(undefined, {
    state,
    chatFixture: true,
    historyHome,
    historyCode: server.historyCode,
  });
  const restored = await room(t, "", {
    server: { ...server, code: server.historyCode },
  });
  await restored.page.emulateMedia({ reducedMotion: "reduce" });
  await restored.login();
  assert.equal(restored.current.selected.address, resumed);
  assert.equal(
    (await restored.call(linked, "chat.history")).chat.status,
    "conflict",
  );
  assert.equal(
    (
      await restored.call(linked, "chat.send", {
        prompt: "changed",
        writeTo: id,
      })
    ).status,
    "conflict",
  );
  assert.equal(await readFile(original, "utf8"), after + "{}\n");
  const prior = await readFile(claude, "utf8");
  const input = shellEditor(restored);
  await input.fill("chat-fixture: append");
  await input.press("Enter");
  await restored.next("screen.input");
  await waitForSelection(restored, "completed");
  const extended = await readFile(claude, "utf8");
  assert.ok(extended.startsWith(prior) && extended.length > prior.length);
});

test("provider history pages archives without leaking server paths or private tool blocks", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "aos-rollouts-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const archive = join(home, ".codex", "archived_sessions");
  await mkdir(archive, { recursive: true });
  const { zstdCompressSync } = await import("node:zlib");
  const { symlink } = await import("node:fs/promises");
  const uuid = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
  const path = (n) =>
    join(archive, "rollout-2026-12-18T02-03-04-" + uuid(n) + ".jsonl");
  for (let n = 0; n < 25; n++) {
    const data = [
      {
        type: "session_meta",
        payload: { id: uuid(n), cwd: "/private/location/demo" },
      },
      {
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: {
            type: "UserMessage",
            content: [{ type: "text", text: "History entry #" + n }],
          },
        },
      },
      {
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: {
            type: "Reasoning",
            content: [{ type: "Text", text: "private" }],
          },
        },
      },
      {
        type: "event_msg",
        payload: { type: "agent_message", message: "Reply" },
      },
    ]
      .map((row) => JSON.stringify(row) + "\n")
      .join("");
    await writeFile(
      path(n) + (n === 0 ? ".zst" : ""),
      n === 0 ? zstdCompressSync(Buffer.from(data)) : data,
    );
  }
  await symlink(path(2), path(25));
  const reader = await readFile("apps/ipp/provider-history.mjs", "utf8");
  function read(input = {}, id = "") {
    return JSON.parse(
      execFileSync(
        process.execPath,
        ["--no-warnings", "--input-type=module", "-e", reader, "codex", id],
        { env: { HOME: home }, input: JSON.stringify(input) },
      ),
    );
  }
  const first = read();
  assert.equal(first.total, 25);
  assert.equal(first.items.length, 24);
  assert.ok(
    first.items.every(
      (s) => s.archived && !s.original && s.workspace === "demo",
    ),
  );
  assert.equal(read({ offset: 24 }).items.length, 1);
  assert.equal(read({ query: "ENTRY #23" }).total, 1);
  const selected = read({}, uuid(0));
  assert.deepEqual(selected.messages, [
    { prompt: "History entry #0" },
    { status: "completed", text: "Reply" },
  ]);
  assert.doesNotMatch(
    JSON.stringify([first, selected]),
    /private|rollout-|\.jsonl/,
  );
  assert.throws(() => read({}, uuid(25)));
});

test("a restored Muse chat shows what the user typed and no setup text", {
  timeout: 60000,
}, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "aos-muse-journal-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const id = "019f1111-2222-7333-8444-555555555555";
  const own = "sessions/2026/12/18/" + id;
  const root = join(home, ".local/share/muse");
  await mkdir(join(root, own), { recursive: true });
  const setup =
    "You are the AOS agent at /local/muse/a on the native server. The browser mounts this server.";
  const prompts = [
    // Muse joins the blocks of a prompt, with a line break or without one.
    "What is in here ?" + setup,
    "And now?\n" + setup,
    "Go on" +
      'Reference only. The user stopped these earlier turns before they finished, and this conversation may not contain them.\n["x"]',
    "What does You are the AOS agent mean?",
  ];
  await writeFile(
    join(root, own, "session.jsonl"),
    prompts
      .map((prompt) => {
        const event = { kind: "started", prompt };
        const record_json = { payload: { kind: "run", record: { event } } };
        return JSON.stringify({ children: [{ record_json }] }) + "\n";
      })
      .join(""),
  );
  const { DatabaseSync } = await import("node:sqlite");
  const index = new DatabaseSync(join(root, "session-index.db"));
  index.exec(
    "CREATE TABLE sessions(session_id,session_name,title,first_user_prompt,workspace_root,model_id,updated_at_us,session_log_path,prompt_count)",
  );
  index
    .prepare("INSERT INTO sessions VALUES (?,'','',?,'/test','',1,?,4)")
    .run(
      id,
      prompts[0],
      join("/home/actor/.local/share/muse", own, "session.jsonl"),
    );
  index.close();
  const reader = await readFile("apps/ipp/provider-history.mjs", "utf8");
  const { messages } = JSON.parse(
    execFileSync(
      process.execPath,
      ["--no-warnings", "--input-type=module", "-e", reader, "muse", id],
      { env: { HOME: home, AOS_PRIVATE_SESSION: "1" }, input: "{}" },
    ),
  );
  assert.deepEqual(
    messages.map((m) => m.prompt),
    ["What is in here ?", "And now?", "Go on", prompts[3]],
  );
});

test("a build runs with the IPP SDK of the renderer, whichever version it was made with", () => {
  const make = (version, contract) => {
    const sdk = `/@ipp/sdk@${version}/index`;
    return {
      id: contract,
      files: { "/@app@1.0.0/index.js": contract, [sdk + ".js"]: contract },
      imports: {
        "/@app@1.0.0/index.ts": { "@ipp/sdk": sdk + ".ts" },
        [sdk + ".ts"]: { "@ipp/sdk": sdk + ".ts" },
      },
    };
  };
  const own = make("1.1.0", "new");
  assert.deepEqual(withRendererSdk(make("1.0.0", "old"), own), {
    ...own,
    id: "old",
    files: { ...own.files, "/@app@1.0.0/index.js": "old" },
  });
  // Most actors never draw, so they have no SDK and need none.
  const plain = { id: "plain", files: { "/@a@1.0.0/i.js": "" }, imports: {} };
  assert.equal(withRendererSdk(plain, own), plain);
});

test("a published app still draws after the server moves to another IPP build", {
  timeout: 150000,
}, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "aos-sdk-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  let server;
  t.after(async () => server?.close());
  async function start(code) {
    server = await startAppServer(undefined, {
      state,
      code,
      chatFixture: true,
    });
    const desk = await room(t, "", { server });
    await desk.page.emulateMedia({ reducedMotion: "reduce" });
    await desk.login();
    return desk;
  }
  const first = await start();
  const address = await startChat(first);
  const chat = (prompt) => fixtureTurn(first, address, prompt);
  for (const request of ["request publish", "request launch"]) {
    const { id } = await chat(request);
    await operatorChange(first, "/server", { op: "approve", id });
    if (request === "request publish") await chat("publish skills");
  }
  const panel = await chat("launch");
  assert.equal(panel.status, "started", JSON.stringify(panel));
  const { pending } = await first.call("/local/_auth", "auth.access.read", {
    host: "/local",
    args: {},
  });
  await operatorChange(first, "/local", { op: "approve", id: pending[0].id });
  const drawn = (desk) =>
    desk.page.waitForFunction(
      () => window.frame?.scene.controls.some((c) => c.action === "increment"),
      undefined,
      { timeout: 20000 },
    );
  await drawn(first);
  await first.page.close();
  await server.close();

  // Everything this server saved comes from an IPP with another protocol.
  const file = join(state, "packages/catalog.json");
  const sdk = "@ipp/sdk@1.1.0";
  const catalog = JSON.parse(await readFile(file, "utf8"));
  const { modules } = catalog.packages[sdk];
  const current = modules["./generated.ts"];
  const older = (text) => text.replace(/(SCHEMA_HASH = )\d+n/, "$11n");
  modules["./generated.ts"] = older(current);
  assert.notEqual(modules["./generated.ts"], current);
  for (const { files } of Object.values(catalog.builds)) {
    const path = `/${sdk}/generated.js`;
    if (files[path]) files[path] = older(files[path]);
  }
  delete catalog.versions[sdk];
  catalog.inputs = {};
  await writeFile(file, JSON.stringify(catalog));

  // The window comes back with the very build it had.
  const second = await start(server.code);
  await drawn(second);
  const { apps } = (await second.call("/server/session", "shell.load")).data;
  assert.ok(apps.some((app) => app.build === panel.build));
  assert.deepEqual(second.failures, []);
  // New apps are checked against the SDK that they will run with.
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.equal(saved.packages[sdk].modules["./generated.ts"], current);
});

test("remote Shell and Access survive a server restart with fresh browser actors", {
  timeout: 200000,
}, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "aos-restart-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  let server;
  t.after(async () => server?.close());
  async function restart(code) {
    if (server) await server.close();
    server = await startAppServer(undefined, {
      state,
      code,
      chatFixture: true,
    });
    const desk = await room(t, "", { server });
    desk.page.on("console", (m) => {
      if (m.type() === "warning" && /Shell|restore|Package/.test(m.text()))
        console.warn(m.text());
    });
    await desk.page.emulateMedia({ reducedMotion: "reduce" });
    await desk.login();
    return desk;
  }
  const first = await restart();
  const code = server.code;
  const local = (desk, op = "read", args = {}) =>
    desk.call("/local/_auth", "auth.access." + op, { host: "/local", args });
  const address = await startChat(first);
  const chat = (prompt) => fixtureTurn(first, address, prompt);
  const change = (op, args) =>
    operatorChange(first, "/server", { op, ...args });
  await change("create", {
    name: "builders",
    note: "Build only",
    target: (await serverAccess(first)).targets[0].id,
    actions: ["packages.build"],
  });
  await change("approve", {
    id: (await chat("request publish shared")).id,
    delegable: true,
  });
  await chat("publish skills");
  await change("approve", { id: (await chat("request launch")).id });
  const panel = await chat("launch");
  assert.equal(panel.status, "started");
  const pending = await local(first);
  const [plain] = pending.pending;
  await operatorChange(first, "/local", { op: "approve", id: plain.id });
  await first.page.waitForFunction(() =>
    window.frame.scene.controls.some((c) => c.action === "increment"),
  );
  // It draws with that access already. Asking to share it replaces the grant.
  const shared = await first.worker().evaluate(
    ([address, role]) => {
      const h = globalThis.testHost;
      return h.rpc(h.entries.get(address), "/local/access", "access.request", {
        role,
        purpose: "Let another application open an Area.",
        reason: "It shows results beside this panel.",
        delegable: true,
        sharing: "Notifications, to place its own Area.",
      });
    },
    [panel.browserAddress, plain.role.name],
  );
  await operatorChange(first, "/local", {
    op: "approve",
    id: shared.id,
    delegable: true,
  });
  // Leave an instance-bound grant in place across a complete server restart.
  const beforeRestart = await first.worker().evaluate(async (address) => {
    const h = globalThis.testHost;
    const source = h.entries.get(address);
    const auth = (op, data) =>
      h.rpc(source, "/local/_auth", "auth." + op, data);
    const {
      grants: [from],
    } = await auth("delegable-grants", {
      address: "/world",
      actions: ["world.allocate"],
    });
    return auth("delegate", {
      binding: from.id,
      resource: from.resource.id,
      to: h.entries.get("/apps/notifications").actor,
      actions: ["world.allocate"],
    });
  }, panel.browserAddress);
  assert.ok(
    (await local(first)).assignments.some(
      (b) => b.managed && b.delegation && b.id === beforeRestart.id,
    ),
  );
  await first.key("Home");
  const area = first.current.scene.areas.find(
    (a) => a.owner === panel.browserAddress,
  );
  await first.call(area.address, "screen.reposition", { x: 12, z: 10 });
  await first.press("menu:agents");
  await first.press("window:" + area.address);
  await first.key("ArrowRight");
  const load = (desk) => desk.call("/server/session", "shell.load");
  const before = await load(first);
  assert.deepEqual(
    before.data.apps.find((a) => a.build === panel.build)?.shelves,
    [[12, 10]],
  );
  assert.deepEqual(before.data.active, [panel.browserAddress.slice(6), 0]);
  // The server's JSON reader may round the last bit of a decimal.
  const bits = (pose) => pose.map((n) => Number(n.toPrecision(12)));
  assert.deepEqual(bits(before.data.pose), bits(first.current.scene.grid.pose));
  await assert.rejects(
    first.call("/server/session", "shell.save", {
      version: 0,
      data: before.data,
    }),
    /another session/,
  );
  const original = await serverAccess(first);
  const localGrant = (await local(first)).issued.find(
    (g) => g.request === shared.id,
  );
  assert.ok(localGrant.saved);
  assert.equal(original.issued.length, 2);
  await change("revoke-approval", { authority: original.approvalRoot });
  await operatorChange(first, "/local", {
    op: "revoke-approval",
    authority: pending.approvalRoot,
  });
  await first.page.close();
  const second = await restart(code);
  const scene = second.current.scene;
  const restored = scene.areas.find((a) => a.owner === panel.browserAddress);
  assert.ok(restored, JSON.stringify(scene.areas.map((a) => a.owner)));
  assert.deepEqual([restored.x, restored.z], [12, 10]);
  assert.equal(scene.grid.active, restored.address);
  assert.deepEqual(bits(scene.grid.pose), bits(before.data.pose));
  const policy = await local(second);
  const actor = policy.actors.find((a) => a.address === panel.browserAddress);
  assert.notEqual(actor.id, panel.id);
  const grant = policy.assignments.find(
    (b) => b.subject === actor.id && b.managed,
  );
  assert.ok(grant);
  assert.ok(!grant.delegable);
  assert.ok(!policy.assignments.some((b) => b.delegation));
  assert.ok(
    !(await serverAccess(second)).assignments.some(
      (b) => b.delegable || b.delegation,
    ),
  );
  assert.equal(policy.pending.length, 0);
  assert.ok(
    (await serverAccess(second)).roles.some((r) => r.name === "builders"),
  );
  const resumed = await serverAccess(second);
  assert.equal(resumed.assignments.length, 2);
  assert.equal(resumed.approvalRoot, null);
  assert.equal(resumed.approvalGrant, null);
  assert.deepEqual(resumed.issued, original.issued);
  assert.equal(policy.approvalGrant, null);
  assert.deepEqual(
    policy.issued.find((g) => g.id === grant.issued),
    localGrant,
  );
  await operatorChange(second, "/server", {
    op: "revoke-issued",
    issued: original.issued[0].id,
  });
  const after = await serverAccess(second);
  assert.deepEqual(after.issued, [original.issued[1]]);
  assert.equal(after.assignments.length, 1);
  assert.equal(after.assignments[0].issued, original.issued[1].id);
  await assert.rejects(
    operatorChange(second, "/server", {
      op: "revoke-issued",
      issued: original.issued[0].id,
    }),
    /already inactive/,
  );
  await operatorChange(second, "/local", {
    op: "revoke-issued",
    issued: localGrant.id,
  });
  await second.key("c");
  assert.ok(!(await load(second)).data.apps.some((a) => a.name === "chat"));
  await second.page.close();
  const third = await restart(code);
  assert.equal(third.current.scene.areas.length, 0);
  assert.equal((await local(third)).pending[0].package.build, panel.build);
  assert.ok(!(await local(third)).issued.some((g) => g.id === localGrant.id));
  assert.deepEqual((await serverAccess(third)).issued, [original.issued[1]]);
  await third.page.close();
  const stranger = await restart();
  assert.ok(
    !(await serverAccess(stranger)).roles.some((r) => r.name === "builders"),
  );
  assert.deepEqual(
    stranger.current.scene.areas.map((a) => a.owner),
    ["/apps/chat"],
  );
  await assert.rejects(
    stranger.call("/server/session", "shell.restore", {
      build: panel.build,
      version: 1,
    }),
    /No such saved launch/,
  );
});

test("Chat restores the stack, continues completed turns and leaves interrupted prompts unsent", {
  timeout: 180000,
}, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "aos-chat-restart-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  let server;
  t.after(async () => server?.close());
  async function restart(code) {
    if (server) await server.close();
    server = await startAppServer(undefined, {
      state,
      code,
      chatFixture: true,
    });
    const desk = await room(t, "", { server });
    await desk.page.emulateMedia({ reducedMotion: "reduce" });
    await desk.login();
    return desk;
  }
  const headers = (desk) =>
    desk.current.scene.controls
      .filter((c) => /^(open|front):/.test(c.action))
      .map((c) => c.action);
  const a = await restart();
  const code = server.code;
  const first = await startChat(a);
  const field = shellEditor(a);
  await field.fill("chat-fixture: Saved answer");
  await field.press("Enter");
  await a.next("screen.input");
  await waitForSelection(a, "completed");
  const second = await startChat(a);
  await a.press("open:" + chatId(first));
  const order = headers(a);
  assert.deepEqual(order, ["open:" + chatId(second), "front:" + chatId(first)]);
  await field.fill("unsent private draft");
  assert.equal(
    (
      await a.call(second, "chat.send", {
        prompt: "chat-fixture: stream on restart",
      })
    ).status,
    "accepted",
  );
  const b = await restart(code);
  assert.equal(b.current.selected.address, first);
  assert.equal(b.current.selected.turns, 1);
  assert.deepEqual(headers(b), order);
  assert.equal(await shellEditor(b).inputValue(), "");
  const interrupted = await b.call(second, "chat.history");
  assert.equal(interrupted.messages.at(-1).status, "interrupted");
  assert.equal(
    interrupted.messages.filter((m) => m.status === "interrupted").length,
    1,
  );
  assert.ok(interrupted.messages.every((m) => !m.text));
  assert.equal(interrupted.chat.status, "interrupted");
  // A result that was seen stays seen. The interruption is news.
  await b.press("menu:agents");
  await waitForAgent(b, first, /Finished/, "none");
  await waitForAgent(b, second, /Interrupted/, "error");
  await b.key("Escape");
  const resumed = shellEditor(b);
  await resumed.fill("chat-fixture: native");
  await resumed.press("Enter");
  await b.next("screen.input");
  await waitForSelection(b, "completed");
  const history = await b.call(first, "chat.history");
  assert.equal(history.messages.length, 4);
  assert.equal(history.messages[3].text, "Codex received native continuation");
  assert.equal((await b.call(second, "chat.delete")).status, "deleted");
  const c = await restart(code);
  assert.equal(c.current.selected.address, first);
  assert.equal(c.current.selected.turns, 2);
  assert.deepEqual(
    (await c.call("/server/session", "chat.list")).chats.map((v) => v.id),
    [chatId(first)],
  );
  await assert.rejects(c.call(second, "chat.history"));
  const stranger = await restart();
  assert.deepEqual(await stranger.call("/server/session", "chat.list"), {
    chats: [],
  });
  await assert.rejects(stranger.call(first, "chat.history"));
});

test("every harness resumes its native session and only dialogue enters the dreaming queue", {
  timeout: 210000,
}, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "aos-dreams-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  let server;
  t.after(async () => server?.close());
  async function restart() {
    await server?.close();
    server = await startAppServer(undefined, {
      state,
      code: server?.code,
      chatFixture: true,
    });
    const desk = await room(t, "#chat", { server });
    await desk.page.emulateMedia({ reducedMotion: "reduce" });
    await desk.login();
    await desk.call("/server/session", "chat.list");
    return desk;
  }
  async function turn(desk, address, prompt) {
    const ack = await desk.call(address, "chat.send", { prompt });
    assert.equal(ack.status, "accepted", address + " " + ack.status);
    for (let i = 0; i < 180; i++) {
      const reply = await desk.call(address, "chat.poll", {
        request: ack.request,
      });
      if (reply.status === "completed") return reply;
      assert.ok(
        ["running", "accepted", "streaming"].includes(reply.status),
        address + " " + reply.status,
      );
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    assert.fail("Timed out waiting for " + address);
  }
  const a = await restart();
  const rooms = [];
  for (const [provider, model, effort] of [
    ["codex", "gpt-6.2-sol", "low"],
    ["claude", "claude-opus-5-5", "low"],
    ["agy", "default", "default"],
    ["muse", "default", "default"],
  ]) {
    const created = await a.call("/server/" + provider, "chat.create", {
      model,
      effort,
    });
    assert.equal(created.status, "created");
    const address = "/server/" + provider + "/" + created.chat.id;
    rooms.push(address);
    const reply = await turn(a, address, "chat-fixture: Saved answer");
    assert.match(reply.text, /Saved answer/);
  }
  const tools = await turn(a, rooms[0], "chat-fixture: tools");
  assert.ok(tools.tools?.length);
  const long = await turn(a, rooms[0], "chat-fixture: long reply");
  const prefix = "Codex received ".padEnd(7999, "x");
  const expected =
    prefix +
    "💡\n" +
    "Long reply with Unicode. 界\n".repeat(5200) +
    "end-of-long-reply";
  assert.ok(Buffer.byteLength(expected) > 128 * 1024);
  assert.equal(long.truncated, false);
  assert.ok(long.next && expected.startsWith(long.text));
  assert.ok(!("textStream" in long));
  async function readLong(desk) {
    const header = await desk.call(rooms[0], "chat.history");
    const last = header.messages.at(-1);
    let whole = last.text,
      offset = last.next;
    assert.ok(offset);
    while (offset) {
      const page = await desk.call(rooms[0], "chat.history", {
        offset,
        before: header.before + header.messages.length,
      });
      const next = page.messages.at(-1);
      assert.ok(!next.next || next.next > offset);
      whole += next.text;
      offset = next.next;
    }
    assert.ok(whole === expected, "Entire reply available through history");
  }
  await readLong(a);
  const b = await restart();
  await readLong(b);
  for (const address of rooms) {
    const history = await b.call(address, "chat.history");
    assert.equal(
      history.chat.status,
      "completed",
      address + " " + history.chat.status,
    );
    assert.equal(history.messages[0].prompt, "chat-fixture: Saved answer");
    assert.match(history.messages[1].text, /Saved answer/);
    const reply = await turn(b, address, "chat-fixture: native");
    assert.match(reply.text, /native continuation/);
  }
  const roots = await readdir(join(state, "providers"));
  assert.equal(roots.length, 4);
  const [workspace] = await readdir(join(state, "dreams"));
  const pending = join(state, "dreams", workspace, "pending");
  const files = (await readdir(pending)).sort();
  assert.equal(files.length, 20);
  const records = await Promise.all(
    files.map(async (file) =>
      JSON.parse(await readFile(join(pending, file), "utf8")),
    ),
  );
  for (const [i, row] of records.entries()) {
    assert.deepEqual(Object.keys(row).sort(), [
      "chat",
      "role",
      "text",
      "timestamp",
      "truncated",
      "turn",
    ]);
    assert.equal(row.role, i % 2 ? "assistant" : "user");
    assert.equal(row.truncated, false);
    if (i % 2) assert.equal(row.turn, records[i - 1].turn);
  }
  assert.equal(records[9].text, tools.text);
  assert.equal(records[10].text, "chat-fixture: long reply");
  assert.equal(records[11].text, expected);
  assert.equal(
    records.filter((r) => r.text === "chat-fixture: Saved answer").length,
    4,
  );
  // Search both the active DB and WAL, including superseded revisions.
  for (const file of await readdir(state)) {
    if (!file.startsWith("chat.db")) continue;
    const raw = await readFile(join(state, file));
    for (const secret of [
      "Saved answer",
      "native continuation",
      "end-of-long-reply",
      "chat-fixture:",
      "aos_update_work",
    ])
      assert.ok(!raw.includes(secret), "Leaked " + secret + " into " + file);
  }
  const codex = roots.find((key) => key.endsWith(chatId(rooms[0])));
  await rm(join(state, "providers", codex), { recursive: true });
  const c = await restart();
  assert.equal(
    (await c.call(rooms[0], "chat.send", { prompt: "never fork" })).status,
    "conflict",
  );
  assert.equal((await readdir(pending)).length, 20);
});
test("the authoring catalog offers the graph library and the semantic vocabulary", async () => {
  const { chat } = JSON.parse(
    await readFile("work/ipp-app/browser/apps.json", "utf8"),
  );
  const { packages } = JSON.parse(
    await readFile("work/ipp-app/native/authoring.json", "utf8"),
  );
  assert.ok(packages["@ipp/graph@3.6.0"].modules["./mermaid.ts"]);
  assert.ok(packages["@aos/semantic-ipp@2.5.0"]);
  // An application carries only what its own manifest asks for.
  assert.ok(chat.graph["@aos/semantic-vocabulary@1.2.0"]);
  assert.ok(!chat.graph["@ipp/graph@3.6.0"]);
});

test("an ordinary IPP window embeds two independent graphs from direct data", {
  timeout: 150000,
}, async (t) => {
  const panel = JSON.parse(
    await compileUI("browser", "scripts/js/ipp-graph-fixture"),
  );
  assert.ok(panel.graph["@ipp/graph@3.6.0"]);
  const root = await mkdtemp(join(tmpdir(), "aos-graph-panel-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp("work/ipp-app/browser", root, { recursive: true });
  await writeFile(join(root, "apps.json"), JSON.stringify({ jobs: panel }));
  const server = await startAppServer(root);
  t.after(() => server.close());
  const desk = await room(t, "#app/jobs", { server });
  await desk.page.emulateMedia({ reducedMotion: "reduce" });
  await desk.login();
  const state = async () => (await desk.call("/apps/jobs", "get-state")).state;
  const actions = () =>
    // A node and the figure on it are one thing to press.
    [
      ...new Set(
        desk.current.scene.controls
          .filter((c) => c.volume)
          .map((c) => c.action),
      ),
    ].sort();
  const all = [
    "graph:east:queue",
    "graph:east:worker",
    "graph:west:queue",
    "graph:west:worker",
  ];
  assert.deepEqual(actions(), all);
  await desk.press("graph:east:worker");
  assert.deepEqual((await state()).selection, {
    viewId: "east",
    nodeId: "worker",
  });
  await desk.press("compare");
  assert.deepEqual(actions(), all.slice(2));
  assert.equal((await state()).selection, null);
  await desk.page.setViewportSize({ width: 980, height: 700 });
  await desk.next("screen.layout");
  await desk.press("graph:west:worker");
  assert.deepEqual((await state()).selection, {
    viewId: "west",
    nodeId: "worker",
  });
  await desk.press("compare");
  assert.deepEqual(actions(), all);
  assert.deepEqual(desk.failures, []);
});

// A window and a 3D graph that describe themselves through the vocabulary.
async function semanticDesk(t, options) {
  const root = await mkdtemp(join(tmpdir(), "aos-semantic-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp("work/ipp-app/browser", root, { recursive: true });
  const apps = JSON.parse(await readFile(join(root, "apps.json"), "utf8"));
  apps.ops = JSON.parse(
    await compileUI("browser", "scripts/js/fixtures/semantic-panel"),
  );
  await options?.apps?.(apps);
  await writeFile(join(root, "apps.json"), JSON.stringify(apps));
  let server = await startAppServer(root, options);
  t.after(server.close);
  server = (await options?.through?.(server)) ?? server;
  const desk = await room(t, options?.route ?? "#app/ops", {
    server,
    init: options?.init,
  });
  await desk.page.emulateMedia({ reducedMotion: options?.motion ?? "reduce" });
  await desk.login();
  return desk;
}
const shellView = "/local/shell";
// Drawn without a graphics card, the glow alone can take most of the time.
const light = "?fx=off#app/ops";
// The text follows the picture, so it can be behind what an actor just did.
async function waitForScreen(desk, pattern) {
  const read = async () => (await desk.call(shellView, "shell.read")).text;
  for (let n = 0; n < 200; n++) {
    const text = await read();
    if (pattern.test(text)) return text;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`${pattern} in\n${await read()}`);
}
/**
 * Waits until a Stage's control shows on a screen what became of its press:
 * held, done, failed, unknown or, with null, nothing. `card` is a Stage that
 * stands in the Shell.
 */
async function waitForPress({ page }, action, press, card) {
  const read = ([action, card]) =>
    window.frame?.scene.controls.find(
      (c) =>
        c.action === action &&
        (card ? c.stage === card : c.application === "/apps/stages"),
    );
  const control = `(${read})(${JSON.stringify([action, card])})`;
  const wanted = JSON.stringify(press);
  await page
    .waitForFunction(`(${control} && (${control}.press ?? null)) === ${wanted}`)
    .catch(async () => {
      const seen = JSON.stringify(await page.evaluate(control));
      assert.fail(`${action} is not ${press}: ${seen}`);
    });
  return page.evaluate(control);
}
const numberOf = (text, pattern) => {
  const found = new RegExp(`(\\d+) ${pattern}`).exec(text);
  assert.ok(found, `${pattern} in\n${text}`);
  return Number(found[1]);
};

test("the Shell reads as text, follows the pointer and highlights without taking input", {
  timeout: 150000,
}, async (t) => {
  const desk = await semanticDesk(t);
  const { page, call, press } = desk;
  const read = async (payload) =>
    (await call(shellView, "shell.read", payload)).text;
  const waitForText = (pattern) => waitForScreen(desk, pattern);
  const first = await read();
  t.diagnostic(first);
  assert.match(first, /application "Ingest" \[focused\]/);
  assert.match(first, /database "events-db" · storage 92% \[needs attention\]/);
  assert.match(first, /flowchart LR/);
  assert.match(first, /%% @layer \S+ "Stores": \d+, \d+/);
  assert.match(first, /image "Colors from quiet to busy"/);
  if (process.env.AOS_TEST_SHOTS)
    await page.screenshot({
      path: join(process.env.AOS_TEST_SHOTS, "panel.png"),
    });
  assert.doesNotMatch(first, /off screen/);

  // Resting the real pointer on a node makes it the thing being asked about.
  const parser = center(desk.current.scene, "graph:pipeline:Parser");
  await page.mouse.move(parser.x, parser.y);
  await waitForText(
    /^pointed at: \d+ item "Parser" in \d+ graph "Ingest pipeline"$/m,
  );
  await press("graph:pipeline:Events");
  assert.equal((await call("/apps/ops", "get-state")).state.focus, "Events");
  const selected = await waitForText(/^selected: .*"events-db"/m);
  const events = numberOf(selected, 'item "events-db" in');

  const layer = () => desk.current.scene.overlay;
  const shot = () => page.screenshot({ type: "png" });
  const plain = await shot();
  const { revision } = await call(shellView, "shell.read");
  const controls = desk.current.scene.controls.length;
  assert.deepEqual(
    await call(shellView, "shell.focus", {
      elements: [events],
      note: "Almost full",
    }),
    { focused: [events], offscreen: [] },
  );
  await page.waitForFunction(() => window.frame.scene.overlay.marks);
  await desk.refresh();
  assert.ok(layer().parts.some((p) => p.label === "Almost full"));
  // The World frames the block itself, and nothing lies over the window.
  assert.deepEqual(
    desk.current.scene.senses.pointing.things.map((thing) => thing.id),
    [String(events)],
  );
  assert.equal(layer().marks.length, 2, "only the note and its paper");
  assert.notDeepEqual(await shot(), plain);
  // A highlight is a picture only. The node under it still takes the click.
  assert.equal(desk.current.scene.controls.length, controls);
  await press("graph:pipeline:Events");
  assert.match(await read(), new RegExp(`^highlighted: ${events}$`, "m"));
  await press("clean");
  const changes = await read({ since: revision });
  assert.match(changes, /database "events-db" · healthy/);
  assert.doesNotMatch(changes, /flowchart/);
  await page.keyboard.press("Escape");
  await page.waitForFunction(
    () =>
      !window.frame.scene.overlay.marks &&
      !window.frame.scene.senses.pointing.things.length,
  );
  await assert.rejects(
    call(shellView, "shell.focus", { elements: [9999] }),
    /not on screen/,
  );
  // On a panel the frame lies in front of the glass, all the way around.
  const button = desk.current.scene.controls.find((c) => c.action === "clean");
  const clip = {
    x: Math.floor(button.x) - 8,
    y: Math.floor(button.y) - 8,
    width: Math.ceil(button.width) + 16,
    height: Math.ceil(button.height) + 16,
  };
  const without = await brightness(page, clip);
  await call(shellView, "shell.focus", {
    elements: [numberOf(first, 'button "Free up space"')],
  });
  await sensed(desk, "a frame", ({ pointing }) => pointing.things.length === 1);
  await page.waitForTimeout(300);
  if (process.env.AOS_TEST_SHOTS)
    await page.screenshot({
      path: join(process.env.AOS_TEST_SHOTS, "frame.png"),
    });
  const framed = await brightness(page, clip);
  assert.ok(
    framed.bright > without.bright + button.width,
    JSON.stringify({ without, framed }),
  );
  await page.keyboard.press("Escape");
  await sensed(desk, "no frame", ({ pointing }) => !pointing.things.length);
  await page.waitForTimeout(300);
  const cleared = await brightness(page, clip);
  assert.ok(cleared.bright < without.bright + 20, JSON.stringify(cleared));

  // Look away, then let an assistant bring the node back into view.
  await page.waitForTimeout(1600);
  for (let n = 0; n < 6; n++) await desk.key("ArrowRight");
  await assert.rejects(
    call(shellView, "shell.reveal", { element: events }),
    /mov/i,
  );
  await page.waitForTimeout(1600);
  await call(shellView, "shell.reveal", { element: events });
  await desk.refresh();
  const { x, y } = center(desk.current.scene, "graph:pipeline:Events");
  assert.ok(x > 200 && x < 760 && y > 100 && y < 580, `${x}, ${y}`);
  assert.deepEqual(desk.failures, []);
});

// How many pixels are at least this bright, how many have the white light of the
// user, and the average. Most text is white, too, but it does not change.
async function brightness(page, clip, level = 150) {
  return page.evaluate(
    async ([data, level]) => {
      const bitmap = await createImageBitmap(
        new Blob([data], { type: "image/png" }),
      );
      const { width, height } = bitmap;
      const ctx = new OffscreenCanvas(width, height).getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      const { data: rgba } = ctx.getImageData(0, 0, width, height);
      let bright = 0,
        yours = 0,
        sum = 0;
      for (let i = 0; i < rgba.length; i += 4) {
        const [r, g, b] = rgba.subarray(i, i + 3);
        const mean = (r + g + b) / 3;
        sum += mean;
        if (mean > level) bright++;
        if (Math.min(r, g, b) > 190) yours++;
      }
      return { bright, yours, mean: sum / (width * height) };
    },
    [new Uint8Array(await page.screenshot({ clip })), level],
  );
}

// Both the Shell and an application light up what is under the pointer.
async function answersPointer(t, motion) {
  const desk = await semanticDesk(t, { motion });
  const { page, press } = desk;
  await page.waitForFunction(() =>
    window.frame.scene.controls.some((c) => c.action === "clean"),
  );
  await desk.refresh();
  const light = (clip, level) => brightness(page, clip, level);
  const until = async (what, clip, good) => {
    let last;
    for (let n = 0; n < 40; n++) {
      last = await light(clip);
      if (good(last)) return last;
      await page.waitForTimeout(80);
    }
    assert.fail(`${what}: ${JSON.stringify(last)}`);
  };
  // An application that has just appeared is still fading in.
  const still = async (clip) => {
    let last, same;
    await until("the picture is still", clip, (l) => {
      same = Math.abs(l.mean - last?.mean) < 0.5 ? same + 1 : 0;
      last = l;
      return same > 8;
    });
    return last;
  };
  const control = (action) => {
    const found = desk.current.scene.controls.find((c) => c.action === action);
    assert.ok(found, action);
    const { x, y, width, height } = found;
    return {
      at: [x + width / 2, y + height / 2],
      clip: {
        x: Math.round(x),
        y: Math.round(y),
        width: Math.round(width),
        height: Math.round(height),
      },
    };
  };
  // One belongs to an application, one to its graph and one to the Shell.
  // The hint over the node is dark, so it cannot pass for light.
  // A flat control gets a white rim, and its face stays glass.
  const rim = (now, calm) => now.yours > calm.yours + 60;
  for (const [action, answers] of [
    ["clean", rim],
    ["graph:pipeline:Parser", (now, calm) => now.mean > calm.mean + 3],
    ["menu:agents", rim],
  ]) {
    const { at, clip } = control(action);
    const away = () => page.mouse.move(700, 660);
    await away();
    const calm = await still(clip);
    await page.mouse.move(...at);
    await until(action + " lights up", clip, (l) => answers(l, calm));
    await away();
    await until(
      action + " calms down",
      clip,
      (l) => Math.abs(l.mean - calm.mean) < 1.5,
    );
  }
  // What closes must not stay on screen.
  const region = { x: 0, y: 70, width: 220, height: 130 };
  const { bright: closed } = await light(region);
  const { at } = control("menu:agents");
  for (let n = 0; n < 2; n++) {
    await page.mouse.click(...at);
    await until("the menu opens", region, (l) => l.bright > closed + 150);
    await page.keyboard.press("Escape");
    await until("the menu closes", region, (l) => l.bright < closed + 25);
    // It must not flash up again before it is gone.
    for (let i = 0; i < 12; i++) {
      const { bright } = await light(region);
      assert.ok(bright < closed + 25, `the menu came back: ${bright}`);
      await page.waitForTimeout(30);
    }
  }
  await desk.refresh();
  await press("clean");
  // The press reaches the application. Its text follows the picture.
  let text;
  for (let n = 0; n < 50; n++) {
    text = (await desk.call(shellView, "shell.read", {})).text;
    if (/database "events-db" · healthy/.test(text)) break;
    await page.waitForTimeout(100);
  }
  assert.match(text, /database "events-db" · healthy/);
  assert.deepEqual(desk.failures, []);
}
test(
  "controls answer the pointer and menus come and go",
  {
    timeout: 150000,
  },
  (t) => answersPointer(t, "no-preference"),
);
test(
  "without motion controls still light up and menus leave at once",
  {
    timeout: 150000,
  },
  (t) => answersPointer(t, "reduce"),
);

/** What the World knows of readers, pointing and voice, once it is so. */
async function sensed(desk, what, good) {
  let last;
  for (let n = 0; n < 100; n++) {
    await desk.page.evaluate(() => {
      window.frame = undefined;
    });
    // Any picture will do. It says what the World was told last.
    await desk.worker().evaluate(() => postMessage({ type: "overlays" }));
    await desk.page.waitForFunction(() => window.frame);
    last = await desk.page.evaluate(() => window.frame.scene);
    if (good(last.senses, last)) return last;
    await desk.page.waitForTimeout(60);
  }
  assert.fail(`${what}: ${JSON.stringify(last.senses)}`);
}
const setConnection = (desk, value) =>
  desk.worker().evaluate(async (value) => {
    const { setConnection } = await import("/connection.mjs");
    setConnection(value);
  }, value);

// The media peer is simulated. Both sounds are real, so they are measured on the
// same path as a microphone and a reply.
function soundPeer() {
  const sound = () => {
    const audio = new AudioContext();
    const tone = audio.createOscillator();
    const volume = audio.createGain();
    const out = audio.createMediaStreamDestination();
    volume.gain.value = 0;
    tone.connect(volume).connect(out);
    tone.start();
    return { volume, stream: out.stream };
  };
  window.sounds = {};
  // Speech comes in syllables.
  window.say = (who, loud) => {
    const { volume } = window.sounds[who];
    clearInterval(volume.timer);
    volume.gain.value = loud;
    if (!loud) return;
    let on = true;
    volume.timer = setInterval(() => {
      on = !on;
      volume.gain.value = on ? loud : 0;
    }, 130);
  };
  navigator.mediaDevices.getUserMedia = async () => {
    window.sounds.you = sound();
    return window.sounds.you.stream;
  };
  window.RTCPeerConnection = class {
    addTrack() {}
    createOffer() {
      return {
        sdp: "v=0\r\ns=browser-fixture-talk\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n",
      };
    }
    setLocalDescription(offer) {
      this.localDescription = offer;
    }
    setRemoteDescription() {
      window.sounds.agent = sound();
      const [track] = window.sounds.agent.stream.getAudioTracks();
      this.ontrack({ track });
      this.connectionState = "connected";
      this.onconnectionstatechange();
    }
    close() {}
  };
}

test("the assistant shows all that it does at once, and its requests and your answers run between it and the Shell", {
  timeout: 240000,
}, async (t) => {
  const historyHome = await mkdtemp(join(tmpdir(), "aos-assistant-"));
  t.after(() => rm(historyHome, { recursive: true, force: true }));
  const desk = await room(t, "#world", {
    chatFixture: true,
    voice: true,
    historyHome,
    init: soundPeer,
  });
  const { page } = desk;
  await desk.login();
  const pages = process.env.AOS_TEST_SHOTS;
  const shot = async (name) =>
    pages && (await page.screenshot({ path: join(pages, `${name}.png`) }));
  const all = (what, ...names) =>
    sensed(
      desk,
      what,
      ({ assistant }) => String(assistant.moods) === String(names),
    );
  const leads = ({ overlay }) =>
    overlay.parts.filter((p) => p.finish === "lead");

  const nobody = await sensed(desk, "nobody", (senses) => senses.assistant);
  assert.equal(nobody.senses.assistant.moods, null);
  assert.equal(nobody.grid.berth, undefined);

  // It comes with the agent in the message line, and the floor of Chat gets rows
  // of tiles for it. The camera has both in the picture.
  await desk.key("c");
  const address = await startChat(desk);
  const { areas, grid, view } = await sensed(
    desk,
    "the assistant at Chat",
    ({ assistant }, { grid }) =>
      assistant.moods?.length === 0 && assistant.from && grid.berth?.pad,
  );
  const chat = areas.find((a) => a.owner === "/apps/chat");
  const { berth } = grid;
  assert.equal(berth.of, chat.address);
  assert.equal(berth.pad.elevation, chat.elevation);
  assert.ok(
    berth.pad.x === chat.x + chat.width || berth.pad.x + 4 === chat.x,
    JSON.stringify(berth),
  );
  const { width, height } = page.viewportSize();
  const cube = boxProjection(
    width,
    height,
    view,
  )([berth.x, berth.elevation + 3, berth.z], [4, 4, 4]);
  assert.ok(cube.x > 0 && cube.x + cube.width < width, JSON.stringify(cube));
  await page.waitForTimeout(1800);
  await shot("cube-rest");

  // A request stands on it, and one light runs to the button of what waits.
  const turn = fixtureTurn(desk, address, "request role screen-reader");
  const asks = await sensed(desk, "it asks", ({ assistant }) =>
    assistant.moods?.includes("waits"),
  );
  const [ask] = leads(asks);
  const list = asks.controls.find((c) => c.action === "menu:waiting");
  assert.match(ask?.key ?? "", /^ask /);
  assert.ok(Math.abs(ask.to[0] - list.x) < list.width, "it ends there");
  await shot("cube-asks");
  await turn;
  await page.waitForTimeout(1500);
  await shot("cube-waits");

  // It still hears and speaks while the question stands, and thinks with it.
  await page.keyboard.press("v");
  await all("it listens", "listening", "waits");
  await page.evaluate(() => window.say("you", 0.2));
  await page.waitForTimeout(1300);
  await shot("cube-waits-listens");
  await page.evaluate(() => window.say("you", 0));
  const ack = await desk.call(address, "chat.send", {
    prompt: "chat-fixture: steps hold",
  });
  // Between two steps it thinks as well.
  await sensed(desk, "it works", ({ assistant }) =>
    ["listening", "working", "waits"].every((m) => assistant.moods.includes(m)),
  );
  const { senses: works } = await sensed(
    desk,
    "ten steps",
    ({ assistant }) => assistant.steps.done === 10,
  );
  assert.ok(works.assistant.moods.includes("waits"));
  await page.waitForTimeout(900);
  await shot("cube-waits-works");
  await page.evaluate(() => window.say("agent", 0.2));
  await sensed(desk, "it speaks", ({ assistant }) =>
    ["speaking", "working", "waits"].every((m) => assistant.moods.includes(m)),
  );
  await page.waitForTimeout(900);
  await shot("cube-waits-speaks");
  // Somebody who talks over it is heard.
  await page.evaluate(() => window.say("you", 0.2));
  await sensed(
    desk,
    "both speak",
    ({ assistant }) =>
      assistant.moods.includes("speaking") &&
      assistant.moods.includes("listening"),
  );
  await page.evaluate(() => {
    window.say("you", 0);
    window.say("agent", 0);
  });

  // The answer runs back, and only then the question is over.
  const review = await page.waitForFunction(() =>
    window.frame.scene.controls.find((c) => c.action === "press:review"),
  );
  const at = await review.jsonValue();
  await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
  // While the pointer is on its card, a light shows where it came from.
  await sensed(desk, "a call", (_, scene) =>
    leads(scene).some((p) => p.key.startsWith("call ")),
  );
  await page.mouse.down();
  await page.mouse.up();
  const dialog = page.getByRole("dialog", { name: "Access control" });
  await dialog.getByRole("button", { name: "Approve" }).click();
  await dialog.getByText("Request approved.").waitFor();
  await page.keyboard.press("Escape");
  const answered = await sensed(desk, "the answer", (_, scene) =>
    leads(scene).some((p) => p.key.startsWith("answer ")),
  );
  const back = leads(answered).find((p) => p.key.startsWith("answer "));
  assert.deepEqual(back.from, ask.to);
  await sensed(
    desk,
    "nothing waits",
    ({ assistant }) =>
      !assistant.moods.includes("waits") && assistant.touch === undefined,
  );

  // What it does ends, and it goes back to rest.
  await desk.call(address, "chat.stop", { request: ack.request });
  await page.keyboard.press("Escape");
  await all("at rest");

  // Without the server nobody hears the user.
  await setConnection(desk, { state: "lost", since: Date.now() });
  await all("it is off", "asleep");
  await page.waitForTimeout(1900);
  await shot("cube-asleep");
  await setConnection(desk, { state: "connected" });
  await sensed(desk, "it is back", ({ assistant }) =>
    assistant.moods?.every((mood) => mood !== "asleep"),
  );
  assert.deepEqual(desk.failures, []);
});

test("the World shows what an agent reads, points at and says, and that the connection is gone", {
  timeout: 240000,
}, async (t) => {
  const historyHome = await mkdtemp(join(tmpdir(), "aos-senses-"));
  t.after(() => rm(historyHome, { recursive: true, force: true }));
  const desk = await semanticDesk(t, {
    motion: "no-preference",
    chatFixture: true,
    voice: true,
    historyHome,
    init: soundPeer,
  });
  const { page } = desk;
  const pages = process.env.AOS_TEST_SHOTS;
  const shot = async (name) =>
    pages && (await page.screenshot({ path: join(pages, `${name}.png`) }));
  const areaOf = (scene, owner) => scene.areas.find((a) => a.owner === owner);

  await desk.key("c");
  const address = await startChat(desk);
  const chat = (prompt) => fixtureTurn(desk, address, prompt);
  const shell = (type, payload = {}) =>
    chat(`shell ${type} ${JSON.stringify(payload)}`);
  for (const role of ["screen-reader", "screen-highlighter"])
    await operatorChange(desk, "/server", {
      op: "approve",
      id: (await chat("request role " + role)).id,
    });
  const label = "Codex";
  const eye = ({ controls }) =>
    controls.find((c) => c.action === "reading:access").tip;
  const idle = await sensed(
    desk,
    "nobody reads",
    ({ reading }) => !reading.marks.length,
  );
  assert.equal(eye(idle), "Nobody is reading your screen");

  // One element gives away its own text and what is in it, and nothing else.
  const all = await shell("shell.read");
  const graph = numberOf(all.text, 'graph "Ingest pipeline"');
  const { senses: whole } = await sensed(
    desk,
    "marks",
    ({ reading }) => reading.marks.length > 5,
  );
  const everything = whole.reading.marks.length;
  await shot("reading-all");
  await sensed(desk, "cooled", ({ reading }) => !reading.marks.length);
  const part = await shell("shell.read", { element: graph });
  const [, block] = /^\s+(\d+)\[\([^\n]*events-db/m.exec(part.text) ?? [];
  assert.ok(block, part.text);
  const read = await sensed(
    desk,
    "marks on the graph",
    ({ reading }) => reading.marks.length > 0,
  );
  await shot("reading-graph");
  const ops = areaOf(read, "/apps/ops");
  const { marks } = read.senses.reading;
  // The first lines also name what is selected, wherever that is.
  const about = marks.filter((m) => m.area === ops.address);
  assert.ok(about.length < everything);
  assert.ok(about.some((m) => m.id === block));
  for (const { id } of marks)
    assert.match(part.text, new RegExp(`\\b${id}\\b`), "it was given away");
  assert.match(eye(read), new RegExp(`^${label}.* is reading your screen$`));
  assert.ok(
    read.overlay.parts.some((p) => p.label === eye(read)),
    "the name can be read without the pointer",
  );

  // The frame stands around the block, and a line comes from the agent.
  await shell("shell.focus", {
    elements: [Number(block)],
    note: "Almost full",
  });
  const { senses } = await sensed(
    desk,
    "a frame",
    ({ pointing }) => pointing.things.length === 1,
  );
  assert.equal(senses.pointing.things[0].id, block);
  assert.equal(senses.pointing.from, areaOf(read, "/apps/chat").address);
  await page.waitForTimeout(1800);
  await shot("pointing");
  await page.keyboard.press("Escape");
  await sensed(desk, "no frame", ({ pointing }) => !pointing.things.length);

  // Whose turn it is comes from the sound and from the provider. While the agent
  // has the words of the user, it still hears them.
  const moods = (...names) =>
    sensed(
      desk,
      names.join() || "at rest",
      ({ assistant }) => String(assistant.moods) === String(names),
    );
  await moods();
  await page.keyboard.press("v");
  const { senses: listening } = await moods("listening");
  assert.equal(
    listening.assistant.floor,
    areaOf(read, "/apps/chat").address,
    "the agent that the message line names",
  );
  await page.waitForTimeout(900);
  await shot("voice-listening");
  await page.evaluate(() => window.say("you", 0.2));
  await page.waitForTimeout(1300);
  await shot("voice-you");
  await page.evaluate(() => window.say("you", 0));
  await moods("listening", "thinking");
  await page.waitForTimeout(700);
  await shot("voice-thinking");
  await page.evaluate(() => window.say("agent", 0.2));
  await moods("speaking");
  await page.waitForTimeout(900);
  await shot("voice-agent");
  await page.evaluate(() => window.say("agent", 0));
  await moods("listening");
  await page.keyboard.press("m");
  await moods();
  assert.equal(await page.getAttribute("canvas", "data-voice"), "muted");
  assert.equal(
    await page.evaluate(
      () => window.sounds.you.stream.getAudioTracks()[0].enabled,
    ),
    false,
  );
  await page.waitForTimeout(900);
  await shot("voice-muted");
  await page.keyboard.press("Escape");
  await moods();

  // Without the server, the World stays and says so.
  await shellEditor(desk).fill("Written before");
  await desk.refresh();
  const sending = desk.current.scene.controls.find(
    (c) => c.inputAction === "submit",
  );
  const { x, y, width, height } = sending;
  const send = () => brightness(page, { x, y, width, height });
  const ready = await send();
  await setConnection(desk, { state: "lost", since: Date.now() });
  const gone = await sensed(
    desk,
    "panels at rest",
    ({ resting }) => resting.panels.length > 0,
  );
  const line = /^Connection lost\. What you see is from \d/;
  assert.ok(gone.overlay.parts.some((p) => line.test(p.label)));
  assert.equal(gone.areas.length, read.areas.length);
  assert.ok(
    gone.senses.resting.panels.every(
      (p) => p.area === areaOf(gone, "/apps/chat").address,
    ),
    "only what needs the server",
  );
  for (const action of ["voice:toggle", "agents:new"])
    assert.ok(!gone.controls.some((c) => c.action === action), action);
  assert.ok(!gone.controls.some((c) => c.inputAction === "submit"));
  await page.keyboard.press("Enter");
  await page.waitForTimeout(1900);
  await shot("lost");
  // Its arrow is dim, on the same key as before.
  assert.ok(ready.bright > 40, `${ready.bright} bright pixels`);
  assert.equal((await send()).bright, 0, "it looks inactive");
  assert.equal(await shellEditor(desk).inputValue(), "Written before");
  await setConnection(desk, { state: "connected" });
  await page.waitForTimeout(450);
  await shot("lost-wakes");
  const back = await sensed(
    desk,
    "panels in use",
    ({ resting }) => !resting.panels.length,
  );
  assert.ok(!back.overlay.parts.some((p) => line.test(p.label)));
  assert.ok(back.controls.some((c) => c.inputAction === "submit"));
  assert.deepEqual(desk.failures, []);
});

test("an observer of the screen text gets it once, then only when it changes", {
  timeout: 150000,
}, async (t) => {
  const desk = await semanticDesk(t);
  const updates = () =>
    desk.worker().evaluate(() => globalThis.screenUpdates.map((u) => u.text));
  await desk.worker().evaluate(async (address) => {
    const host = globalThis.testHost;
    globalThis.screenUpdates = [];
    const watcher = host.register(
      "/apps/watcher",
      {
        actorType: "watcher",
        description: "Collect screen text",
        messages: {
          "state-changed": {
            directions: ["incoming"],
            description: "Screen text",
            schema: { type: "object" },
          },
        },
      },
      async ({ message }) => {
        globalThis.screenUpdates.push(message.payload.record.payload);
      },
      false,
    );
    const { role } = await import("/areas.mjs");
    const record = host.core({ op: "description", address });
    const grant = await role(host, "watch-screen", record, ["shell.follow"]);
    await host.call(`${host.namespace}/_auth`, "auth.roles.assign", {
      ...grant,
      subject: watcher.actor.id,
    });
    await host.rpc(watcher, record.actor, "shell.follow", {});
  }, shellView);
  await desk.page.waitForTimeout(700);
  const initial = await updates();
  assert.ok(initial.length >= 1);
  assert.match(initial[0], /events-db/);
  assert.equal((await desk.call(shellView, "get-state")).state.text, undefined);
  await desk.page.waitForTimeout(700);
  assert.equal((await updates()).length, initial.length, "quiet while idle");
  await desk.press("clean");
  await desk.page.waitForTimeout(700);
  const later = await updates();
  assert.ok(later.length > initial.length);
  assert.match(later.at(-1), /database "events-db" · healthy/);
  assert.deepEqual(desk.failures, []);
});

test("a chat agent sees and marks only the screen that asked, after each role is approved", {
  timeout: 240000,
}, async (t) => {
  const historyHome = await mkdtemp(join(tmpdir(), "aos-screens-"));
  t.after(() => rm(historyHome, { recursive: true, force: true }));
  const desk = await semanticDesk(t, { chatFixture: true, historyHome });
  // Another operator with the same application, in a different state.
  const { server } = desk;
  const other = await room(t, "#app/ops", {
    server: { ...server, code: server.historyCode },
  });
  await other.page.emulateMedia({ reducedMotion: "reduce" });
  await other.login();
  await other.press("clean");
  await desk.key("c");
  const address = await startChat(desk);
  const chat = (prompt) => fixtureTurn(desk, address, prompt);
  const shell = (type, payload = {}) =>
    chat(`shell ${type} ${JSON.stringify(payload)}`);
  const approve = async (role) =>
    operatorChange(desk, "/server", {
      op: "approve",
      id: (await chat("request role " + role)).id,
    });
  assert.equal((await shell("shell.read")).denied, true);
  await approve("screen-reader");
  await waitForScreen(desk, /message from the user "chat-fixture/);
  const seen = await shell("shell.read");
  assert.equal(seen.type, "shell.result", JSON.stringify(seen));
  assert.match(seen.text, /application "Ingest"/);
  assert.match(seen.text, /flowchart LR/);
  assert.match(seen.text, /database "events-db" · storage 92%/);
  assert.match(seen.text, /message from the user "chat-fixture/);
  assert.equal((await shell("shell.screen")).denied, true);
  const permission = await chat("request role screen-capture");
  await operatorChange(desk, "/server", { op: "approve", id: permission.id });
  const field = shellEditor(desk);
  await field.fill("Private unsent text");
  const uploads = [];
  desk.page.context().on("request", (request) => {
    if (new URL(request.url()).pathname === "/screen-image")
      uploads.push(request.postDataBuffer());
  });
  // The field is narrower while the agent works, because Stop is beside it.
  const working = desk.page.waitForFunction(() => {
    const { controls } = window.frame.scene.overlay;
    return (
      controls.some((c) => c.action?.startsWith("stop:")) &&
      controls.find((c) => c.editor?.sensitive)
    );
  });
  const screenshot = await shell("shell.screen");
  assert.equal(screenshot.type, "shell.result", JSON.stringify(screenshot));
  assert.equal(screenshot.mediaType, "image/png");
  assert.ok(
    screenshot.width > 0 &&
      screenshot.height > 0 &&
      Math.max(screenshot.width, screenshot.height) <= 1440,
  );
  assert.equal(screenshot.stream, undefined);
  assert.equal(uploads.length, 1);
  assert.equal(await field.inputValue(), "Private unsent text");
  const protectedDraft = await desk.page.evaluate(
    async ({ bytes, box }) => {
      const picture = await createImageBitmap(
        new Blob([bytes], { type: "image/png" }),
      );
      const canvas = new OffscreenCanvas(picture.width, picture.height);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(picture, 0, 0);
      const pixels = ctx.getImageData(
        box.x + 4,
        box.y + 4,
        box.width - 8,
        box.height - 8,
      ).data;
      const visible = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      return (
        pixels.every((v, i) => v === (i % 4 === 3 ? 255 : 0)) &&
        visible.some((v, i) => i % 4 !== 3 && v > 0)
      );
    },
    {
      bytes: new Uint8Array(uploads[0]),
      box: await (await working).jsonValue(),
    },
  );
  assert.ok(protectedDraft, "Only the screenshot blacks out the draft");
  // A picture shows everything in view, so everything counts as read.
  const { senses: pictured } = await sensed(
    desk,
    "marks after a picture",
    ({ reading }) => reading.marks.length > 0,
  );
  const visible = numberOf(seen.text, 'button "Free up space"');
  assert.ok(pictured.reading.marks.some((m) => m.id === String(visible)));
  const policy = await serverAccess(desk);
  const role = policy.history.find((r) => r.id === permission.id).role.id;
  const binding = policy.assignments.find((b) => b.role === role).id;
  await operatorChange(desk, "/server", { op: "revoke", binding });
  assert.equal((await shell("shell.screen")).denied, true);
  assert.equal(uploads.length, 1);
  // Reading does not include drawing, and drawing does not include moving.
  const node = numberOf(seen.text, 'database "events-db"');
  const target = { elements: [node], note: "This one" };
  assert.equal((await shell("shell.focus", target)).denied, true);
  await approve("screen-highlighter");
  assert.deepEqual((await shell("shell.focus", target)).focused, [node]);
  await desk.page.waitForFunction(() => window.frame.scene.overlay.marks);
  assert.equal((await shell("shell.reveal", { element: node })).denied, true);
  await other.refresh();
  assert.ok(!other.current.scene.overlay.marks);
  const { reading: unread, pointing } = other.current.scene.senses;
  assert.deepEqual([unread.marks, pointing.things], [[], []]);
  assert.equal(
    other.current.scene.controls.find((c) => c.action === "reading:access").tip,
    "Nobody is reading your screen",
  );
  assert.equal(
    (await shell("shell.focus", { elements: [9999] })).type,
    "error",
  );
  // Approval here gave the other login nothing. Once approved there, a
  // prompt from that login reaches its own screen.
  await other.key("c");
  const theirs = await startChat(other);
  const ask = (prompt) => fixtureTurn(other, theirs, prompt);
  assert.equal((await ask("shell shell.read {}")).denied, true);
  await operatorChange(other, "/server", {
    op: "approve",
    id: (await ask("request role screen-reader")).id,
  });
  assert.equal((await ask("shell shell.screen {}")).denied, true);
  const elsewhere = await ask("shell shell.read {}");
  const screen = await ask(
    "query " +
      JSON.stringify([
        "aos_find",
        { host: "/local", scope: "screen", text: "events-db", limit: 2 },
      ]),
  );
  assert.ok(
    screen.revision &&
      screen.matches.some((e) => e.element && e.text.includes("events-db")),
  );
  assert.equal(elsewhere.type, "shell.result", JSON.stringify(elsewhere));
  assert.match(elsewhere.text, /database "events-db" · healthy/);
  assert.deepEqual(desk.failures, []);
  assert.deepEqual(other.failures, []);
});

test("an agent asks on a card, and each answer reaches it as the next prompt", {
  timeout: 300000,
}, async (t) => {
  const historyHome = await mkdtemp(join(tmpdir(), "aos-cards-"));
  t.after(() => rm(historyHome, { recursive: true, force: true }));
  const desk = await semanticDesk(t, { chatFixture: true, historyHome });
  const { page } = desk;
  const pages = process.env.AOS_TEST_SHOTS;
  const shot = async (name) =>
    pages && (await page.screenshot({ path: join(pages, `${name}.png`) }));
  await desk.key("c");
  const address = await startChat(desk);
  const chat = (prompt) => fixtureTurn(desk, address, prompt);
  const send = (to, type, payload = {}) =>
    chat(`send ${to} ${type} ${JSON.stringify(payload)}`);
  const service = "/local/stages";
  const card = (stage, action) =>
    page.waitForFunction(
      ([stage, action]) =>
        window.frame.scene.controls.find(
          (c) => c.stage === stage && c.action === action,
        ),
      [stage, action],
    );
  const press = async (stage, action) => {
    // A question that just appeared ignores a press meant for something else.
    await card(stage, action);
    await page.waitForTimeout(450);
    const { x, y, width, height } = await (
      await card(stage, action)
    ).jsonValue();
    await page.mouse.click(x + width / 2, y + height / 2);
  };
  const gone = (stage) =>
    page.waitForFunction(
      (stage) => !window.frame.scene.controls.some((c) => c.stage === stage),
      stage,
    );
  const prompts = async () =>
    (await desk.call(address, "chat.history")).messages
      .map((m) => m.prompt)
      .filter(Boolean);
  const answered = async (pattern) => {
    for (let n = 0; n < 100; n++) {
      const found = (await prompts()).find((p) => pattern.test(p));
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail(`${pattern} in ${JSON.stringify(await prompts())}`);
  };

  const question = {
    title: "Deploy the parser",
    place: "shell",
    elements: [
      {
        id: "where",
        type: "choice",
        label: "Where to?",
        options: ["Staging", "Production"],
      },
    ],
  };
  assert.equal((await send(service, "stage.open", question)).denied, true);
  await operatorChange(desk, "/server", {
    op: "approve",
    id: (await chat("request role stage-presenter")).id,
  });
  const started = Date.now();
  const { stage, ...rest } = await send(service, "stage.open", question);
  assert.ok(stage, JSON.stringify(rest));
  await card(stage, "pick:where:0");
  t.diagnostic(`shown within ${Date.now() - started} ms of the prompt`);
  const text = async () => (await desk.call(shellView, "shell.read", {})).text;
  const seen = await text();
  assert.match(seen, /stage "Deploy the parser" · from \S*codex/);
  assert.match(seen, /choice "Where to\?" · options Staging, Production/);
  await shot("card-choice");
  await press(stage, "pick:where:0");
  await gone(stage);
  assert.equal(
    await answered(/^On your Stage "Deploy the parser"/),
    `On your Stage "Deploy the parser" (${stage}): chose for "Where to?": Staging`,
  );
  // The agent has not seen the answer in a reply yet, so it cannot undo it.
  const undo = { set: [{ id: "where", selected: "Production" }] };
  const clash = await send(stage, "stage.update", undo);
  assert.equal(clash.conflicts?.[0].by, "user", JSON.stringify(clash));
  const [where] = clash.changed;
  assert.equal(where.selected, "Staging");

  // A form keeps what was typed while the agent updates its progress.
  const form = await send(service, "stage.open", {
    title: "Release notes",
    place: "shell",
    elements: [
      {
        id: "about",
        type: "text",
        label:
          "The build is still running. Fill this in while it finishes, and I will publish both together.",
      },
      { id: "build", type: "progress", label: "Build", value: 0.2 },
      { id: "title", type: "input", label: "Title" },
      { id: "count", type: "input", kind: "number", label: "Changes" },
      {
        id: "tell",
        type: "choice",
        label: "Tell",
        options: ["Team", "Customers"],
        multiple: true,
      },
    ],
  });
  const buffer = page.locator("textarea[data-ipp-native-text]");
  const typing = (value) =>
    page.waitForFunction(
      (value) =>
        document.activeElement?.dataset.ippNativeText !== undefined &&
        document.activeElement.value === value,
      value,
    );
  await press(form.stage, "edit:title");
  await typing("");
  await page.keyboard.type("Faster parser");
  await typing("Faster parser");
  await send(form.stage, "stage.update", {
    set: [{ id: "build", value: 0.9 }],
  });
  assert.equal(await buffer.inputValue(), "Faster parser");
  await page.keyboard.press("Enter");
  await typing("");
  await page.keyboard.type("many");
  await typing("many");
  await press(form.stage, "pick:tell:0");
  await shot("card-form");
  // The composer waits while a card has the keyboard, and keeps its place.
  assert.match(await text(), /input "Title" · purpose Type here/);
  assert.doesNotMatch(await text(), /Faster parser/);
  await press(form.stage, "press:stage");
  await page.waitForFunction(() =>
    window.frame.scene.overlay.parts.some((p) =>
      /Enter a number/.test(p.label),
    ),
  );
  await shot("card-error");
  await press(form.stage, "edit:count");
  await typing("many");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("12");
  await typing("12");
  await press(form.stage, "press:stage");
  await gone(form.stage);
  assert.equal(
    await answered(/^On your Stage "Release notes"/),
    `On your Stage "Release notes" (${form.stage}): sent\nTitle: Faster parser\nChanges: 12\nTell: Team`,
  );

  // An answer is complete with the Send. An order is not, so its card stays
  // until the agent has said how it went, here and on another screen.
  const other = await room(t, "#world", { server: desk.server, as: desk });
  await other.refresh();
  const order = await send(service, "stage.open", {
    title: "Restart",
    place: "shell",
    elements: [
      { id: "now", type: "button", label: "Restart now" },
      { id: "later", type: "button", label: "Tonight" },
    ],
  });
  const both = (action, state) =>
    Promise.all(
      [desk, other].map((d) => waitForPress(d, action, state, order.stage)),
    );
  await both("press:now", null);
  await chat(
    `presses ${JSON.stringify([
      { updates: [{ id: "now", press: "failed", reason: "It is busy" }] },
      { hold: true },
      { updates: [{ id: "later", press: "working" }] },
    ])}`,
  );
  await press(order.stage, "press:now");
  await both("press:now", "failed");
  await shot("card-press-failed");
  // Its agent stops in the middle of the second try.
  await press(order.stage, "press:now");
  await both("press:now", "held");
  await shot("card-press-held");
  await other.page.reload();
  await other.refresh();
  await both("press:now", "held");
  await conversation(desk, address).stop();
  await both("press:now", "unknown");
  // Neither did this one arrive, nor does anybody know about the other one.
  const link = (error) =>
    desk.worker().evaluate((error) => {
      const host = globalThis.testHost;
      host.sends ??= host.call;
      host.call = (to, type, ...rest) =>
        error && type === "stages.act"
          ? new Promise((_, reject) => setTimeout(reject, 700, Error(error)))
          : host.sends.call(host, to, type, ...rest);
    }, error);
  await link("Peer disconnected");
  await press(order.stage, "press:later");
  await waitForPress(desk, "press:later", "held", order.stage);
  await waitForPress(desk, "press:later", "failed", order.stage);
  await link("Peer disconnected; outcome unknown");
  await press(order.stage, "press:later");
  await waitForPress(desk, "press:later", "held", order.stage);
  await waitForPress(desk, "press:later", "unknown", order.stage);
  await waitForPress(other, "press:later", null, order.stage);
  await link();
  await press(order.stage, "press:later");
  // It says that it goes on, but it waits for nothing when its turn ends.
  await both("press:later", "unknown");
  await answered(/^On your Stage "Restart" .*: pressed "Tonight"/);
  await conversation(desk, address).status("completed");
  await send(order.stage, "stage.update", {
    set: [{ id: "later", press: "done" }],
  });
  await waitForPress(desk, "press:later", "done", order.stage);
  await shot("card-press-done");
  await gone(order.stage);
  await other.page.waitForFunction(
    (stage) => !window.frame.scene.controls.some((c) => c.stage === stage),
    order.stage,
  );
  assert.deepEqual(other.failures, []);

  // Closing a card starts no turn. The agent finds out when it looks.
  const before = (await prompts()).length;
  const closed = await send(service, "stage.open", question);
  await press(closed.stage, "close");
  await gone(closed.stage);
  await assert.rejects(send(closed.stage, "stage.read"), /Not found|ActorGone/);
  assert.equal((await prompts()).length, before + 2);

  // The Stage reads a table's rows, so a missing source shows here. The
  // checks on the agent's access are in app_stages.rs.
  const instances = {
    title: "Unhealthy instances",
    place: "shell",
    elements: [
      {
        id: "hosts",
        type: "table",
        label: "Which one first?",
        columns: ["name", "health"],
        source: { actor: "/local/missing" },
        select: true,
      },
    ],
  };
  const labelled = (label) =>
    page.waitForFunction(
      (label) =>
        window.frame.scene.overlay.parts.some((p) => p.label?.includes(label)),
      label,
    );
  const missing = await send(service, "stage.open", instances);
  await labelled("This data is not available");
  await press(missing.stage, "close");
  await gone(missing.stage);
  // No actor on this server offers rows yet. Stand in for one.
  await desk.worker().evaluate(() => {
    const host = globalThis.testHost;
    const call = host.call.bind(host);
    host.call = async (to, type, payload, ...rest) => {
      if (type !== "stages.rows") return call(to, type, payload, ...rest);
      const { offset } = payload;
      const rows = Array.from({ length: Math.min(8, 10 - offset) }, (_, i) => ({
        id: `i-${offset + i}`,
        cells: [`web-${offset + i}`, "alarm"],
      }));
      return { rows, offset, total: 10 };
    };
  });
  const table = await send(service, "stage.open", instances);
  await labelled("Rows 1 to 8 of 10");
  await shot("card-table");
  assert.match(await text(), /table "Which one first\?"/);
  await press(table.stage, "rows:hosts:next");
  await labelled("Rows 9 to 10 of 10");
  await press(table.stage, "row:hosts:i-9");
  await press(table.stage, "press:stage");
  await gone(table.stage);
  assert.equal(
    await answered(/^On your Stage "Unhealthy instances"/),
    `On your Stage "Unhealthy instances" (${table.stage}): sent\nWhich one first?: i-9`,
  );

  // The button is about something else by the time the user presses it.
  const late = await send(service, "stage.open", {
    title: "Clean up",
    place: "shell",
    elements: [
      { id: "scan", type: "progress", label: "Scan", value: 0.1 },
      {
        id: "env",
        type: "group",
        label: "Staging",
        children: [
          { id: "what", type: "text", label: "Deletes all logs." },
          { id: "go", type: "button", label: "Start" },
        ],
      },
    ],
  });
  await card(late.stage, "press:go");
  const showing = (revision) =>
    page.waitForFunction(
      ([stage, revision]) =>
        window.frame.scene.controls.some(
          (c) =>
            c.stage === stage && c.action === "press:go" && c.seen === revision,
        ),
      [late.stage, revision],
    );
  const renamed = await send(late.stage, "stage.update", {
    set: [{ id: "env", label: "Production" }],
  });
  const turns = (await prompts()).length;
  await assert.rejects(
    desk.call("/server/session", "stages.act", {
      stage: late.stage,
      revision: late.base,
      id: "go",
      event: "press",
    }),
    /"Production" just changed, so this did not count/,
  );
  await labelled('"Production" just changed');
  // The reason stays while the agent goes on, and progress holds nothing back.
  const scanned = await send(late.stage, "stage.update", {
    base: renamed.base,
    set: [{ id: "scan", value: 0.8 }],
  });
  await showing(scanned.base);
  await labelled('"Production" just changed');
  await shot("card-refused");
  assert.equal((await prompts()).length, turns + 1);
  await press(late.stage, "press:go");
  assert.equal(
    await answered(/^On your Stage "Clean up"/),
    `On your Stage "Clean up" (${late.stage}): pressed "Start"`,
  );
  // This agent never says what became of it, so its card stays.
  await waitForPress(desk, "press:go", "unknown", late.stage);
  await send(late.stage, "stage.close");
  await gone(late.stage);

  // On a phone several questions share the screen. Targets stay large enough
  // for a finger, and those that do not fit fold to their title.
  await page.setViewportSize({ width: 390, height: 844 });
  const stages = [];
  for (const title of ["First", "Second", "Third", "Fourth"])
    stages.push(
      (await send(service, "stage.open", { ...question, title })).stage,
    );
  await card(stages[3], "close");
  await page.waitForFunction(() => window.frame.viewport.width === 390);
  const boxes = await page.evaluate(
    (stages) =>
      window.frame.scene.controls
        .filter((c) => stages.includes(c.stage))
        .map(({ x, y, width, height, action, stage }) => ({
          x,
          y,
          width,
          height,
          action,
          card: stages.indexOf(stage),
        })),
    stages,
  );
  t.diagnostic(JSON.stringify(boxes));
  await shot("card-phone");
  assert.deepEqual([...new Set(boxes.map((b) => b.card))].sort(), [0, 1, 2, 3]);
  for (const box of boxes) {
    assert.ok(box.x >= 0 && box.x + box.width <= 390, JSON.stringify(box));
    assert.ok(box.y >= 0 && box.y + box.height <= 844, JSON.stringify(box));
    if (box.action.startsWith("pick:"))
      assert.ok(box.height >= 40, JSON.stringify(box));
  }
  const cards = Map.groupBy(boxes, (b) => b.card);
  const spans = [...cards.values()]
    .map((c) => [
      Math.min(...c.map((b) => b.y)),
      Math.max(...c.map((b) => b.y + b.height)),
    ])
    .sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < spans.length; i++)
    assert.ok(spans[i - 1][1] <= spans[i][0], JSON.stringify(spans));
  assert.deepEqual(desk.failures, []);
});

test("a Stage stands on the grid, changes in part and reports what the user does", {
  timeout: 300000,
}, async (t) => {
  const historyHome = await mkdtemp(join(tmpdir(), "aos-stages-"));
  t.after(() => rm(historyHome, { recursive: true, force: true }));
  const desk = await semanticDesk(t, {
    chatFixture: true,
    historyHome,
    init: watchLights,
  });
  const { page } = desk;
  const pages = process.env.AOS_TEST_SHOTS;
  const shot = async (name) =>
    pages && (await page.screenshot({ path: join(pages, `${name}.png`) }));
  await desk.key("c");
  const address = await startChat(desk);
  const chat = (prompt) => fixtureTurn(desk, address, prompt);
  const send = (to, type, payload = {}) =>
    chat(`send ${to} ${type} ${JSON.stringify(payload)}`);
  const service = "/local/stages";
  const reads = (pattern) => waitForScreen(desk, pattern);
  const prompted = async (pattern) => {
    for (let n = 0; n < 100; n++) {
      const { messages, chat, queue } = await desk.call(
        address,
        "chat.history",
      );
      const found = messages.find((m) => pattern.test(m.prompt ?? ""));
      if (found && chat.status === "completed" && !queue.length)
        return found.prompt;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail(String(pattern));
  };
  const stands = (title) =>
    page.waitForFunction(
      (title) => window.frame.scene.areas.find((a) => a.title === title),
      title,
    );
  /** `card` is the Stage when it is one. */
  const press = async (action, card) => {
    await page.waitForTimeout(450);
    const control = await (
      await page.waitForFunction(
        ({ action, card }) =>
          window.frame.scene.controls.find(
            (c) =>
              c.action === action &&
              (card ? c.stage === card : c.application === "/apps/stages"),
          ),
        { action, card },
      )
    ).jsonValue();
    await page.mouse.click(
      control.x + control.width / 2,
      control.y + control.height / 2,
    );
  };
  await operatorChange(desk, "/server", {
    op: "approve",
    id: (await chat("request role stage-presenter")).id,
  });
  const pipeline = {
    title: "Ingest pipeline",
    elements: [
      {
        id: "stores",
        type: "group",
        label: "Stores",
        children: [
          {
            id: "events",
            type: "item",
            kind: "database",
            label: "events-db",
            status: "92% full",
            attention: true,
          },
          {
            id: "archive",
            type: "item",
            kind: "database",
            label: "archive",
            status: "healthy",
          },
        ],
      },
      { id: "backfill", type: "progress", label: "Backfill", value: 0.4 },
      { id: "clean", type: "button", label: "Free up space" },
      {
        id: "map",
        type: "graph",
        label: "Pipeline",
        graph:
          "flowchart LR\n gateway --> parser{Priority} --> db[(events-db)]\n parser --> cache",
      },
    ],
  };
  const { stage, base } = await send(service, "stage.open", pipeline);
  assert.ok(stage);
  const area = await (await stands("Ingest pip")).jsonValue();
  await reads(/stage "Ingest pipeline"[^\n]*from \S*codex/);
  const seen = await reads(/flowchart LR/);
  assert.match(seen, /database "events-db" · 92% full/);
  assert.match(seen, /button "Free up space"/);
  // Its floor asks for attention, and it is one of the things that wait.
  assert.equal(area.state, "attention");
  await page.waitForTimeout(1800);
  await shot("stage-grid");
  // The list can still be open from the request for access.
  const toFront = async () => {
    await desk.refresh();
    if (!desk.current.scene.controls.some((c) => c.action === "front")) {
      await desk.press("menu:waiting");
      await page.waitForTimeout(400);
      await desk.refresh();
    }
    await shot("stage-waiting");
    await desk.press("front");
    await page.waitForTimeout(1200);
  };
  await toFront();
  await shot("stage-front");

  await send(stage, "stage.listen", {
    events: [{ id: "map/parser", on: ["open"] }],
  });
  // Change a few fields, leaving the rest in place.
  const update = await send(stage, "stage.update", {
    base,
    set: [
      { id: "events", status: "97% full" },
      { id: "map/cache", attention: true },
      { id: "map/parser", size: "large", emphasis: "high" },
    ],
  });
  assert.equal(update.conflicts, undefined, JSON.stringify(update));
  await reads(/database "events-db" · 97% full/);
  await reads(/%% @emphasis high: \d+/);
  // The text feed can lead the rendered controls. A click on the previous
  // revision is correctly rejected when the node itself has changed.
  await page.waitForFunction(
    (revision) =>
      window.frame.scene.controls.some(
        (c) => c.action === "graph:map:parser" && c.seen === revision,
      ),
    update.base,
  );
  await shot("stage-changed");
  // What no screen could draw is refused, and the agent reads which field.
  const crooked = await send(stage, "stage.update", {
    set: [{ id: "map/cache", to: [{ id: "map/db", arrow: "back" }] }],
  });
  assert.match(
    JSON.stringify(crooked),
    /map\/cache: to\/0\/arrow: Use forward, both, none/,
  );
  await press("graph:map:parser");
  const opened = `On your Stage "Ingest pipeline" (${stage}): open "Priority" [map/parser]`;
  assert.equal(
    await prompted(/^On your Stage "Ingest pipeline" .*: open /),
    opened,
  );
  await press("press:clean");
  assert.equal(
    await prompted(/^On your Stage "Ingest pipeline" .*: pressed /),
    `On your Stage "Ingest pipeline" (${stage}): pressed "Free up space"`,
  );
  // On the ground that goes from its floor to the window with the
  // conversation, as something that the user did.
  const pressed = await page.waitForFunction(() =>
    window.lights.find((s) => s.by === "you"),
  );
  const { kind, from, to } = await pressed.jsonValue();
  const own = desk.current.scene.areas.find((a) => a.title === "Ingest pip");
  assert.deepEqual([kind, from, to], ["tell", own.address, "/apps/chat"]);
  const history = await desk.call(address, "chat.history");
  const clicks = history.messages.filter((m) => m.prompt === opened);
  assert.equal(clicks.length, 1);
  const [event] = clicks[0].inbox.events;
  assert.ok(event.id && event.causation && event.from.id);
  assert.equal(event.from.address, stage);
  assert.equal(event.message.type, "stage.event");
  assert.equal(event.message.payload.id, "map/parser");
  assert.equal(event.message.payload.label, "Priority");
  assert.equal(event.message.payload.observedRevision, update.base);
  const followup = history.messages.findIndex((m) =>
    m.prompt?.includes("stage.update"),
  );
  assert.ok(followup >= 0);
  assert.deepEqual(
    history.messages[followup + 1].tools.map((t) => t.name),
    ["aos_send"],
  );

  // Reading and closing work like for any other window.
  const read = await send(stage, "stage.read", { id: "stores" });
  assert.deepEqual(
    read.elements.map((e) => e.id),
    ["stores", "events", "archive"],
  );
  await send(stage, "stage.close");
  await page.waitForFunction(
    () => !window.frame.scene.areas.some((a) => a.title === "Ingest pip"),
  );

  // Nothing is drawn that the agent did not create. A graph stands alone until
  // there is something to write, and keeps standing beside it.
  const map = await send(service, "stage.open", {
    title: "Only a map",
    elements: [
      {
        id: "map",
        type: "graph",
        label: "Pipeline",
        size: "large",
        graph: "flowchart LR\n gateway --> parser --> db[(events-db)]",
      },
    ],
  });
  assert.ok(map.stage, JSON.stringify(map));
  await stands("Only a map");
  const drawn = () =>
    page.evaluate(() =>
      // A node and the figure on it are one thing to press.
      [
        ...new Set(
          window.frame.scene.controls
            .filter((c) => c.application === "/apps/stages")
            .map((c) => c.action),
        ),
      ].sort(),
    );
  const nodes = ["graph:map:db", "graph:map:gateway", "graph:map:parser"];
  await page.waitForFunction(() =>
    window.frame.scene.controls.some((c) => c.action === "graph:map:db"),
  );
  assert.deepEqual(await drawn(), nodes);
  const alone = await (await stands("Only a map")).jsonValue();
  assert.ok(alone.width <= 20, `a floor of ${alone.width} for three nodes`);
  await shot("stage-map");
  await send(map.stage, "stage.update", {
    base: map.base,
    set: [{ id: "note", type: "text", label: "All events enter here." }],
  });
  await page.waitForFunction(() =>
    window.frame.scene.controls.some(
      (c) => c.application === "/apps/stages" && c.action === "close",
    ),
  );
  assert.deepEqual(await drawn(), ["close", ...nodes]);
  await shot("stage-map-note");
  // A question that comes later and inside a group is asked like any other.
  const waits = (state) =>
    page.waitForFunction(
      (state) =>
        window.frame.scene.areas.find((a) => a.title === "Only a map")
          ?.state === state,
      state,
    );
  await send(map.stage, "stage.update", {
    set: [
      { id: "plan", type: "group", label: "Clean up staging" },
      { id: "logs", type: "text", in: "plan", label: "Deletes all logs." },
      { id: "go", type: "button", in: "plan", label: "Start" },
    ],
  });
  await waits("attention");
  await toFront();
  await press("press:go");
  assert.equal(
    await prompted(/^On your Stage "Only a map" .*: pressed /),
    `On your Stage "Only a map" (${map.stage}): pressed "Start"`,
  );
  await send(map.stage, "stage.close");
  await page.waitForFunction(
    () => !window.frame.scene.areas.some((a) => a.title === "Only a map"),
  );

  // Enter goes on to the next field, and no key gets lost on the way there. An
  // "a" that arrives too early would open Access control.
  let before;
  for (const place of ["grid", "shell"]) {
    const title = `Trip ${place}`;
    const form = await send(service, "stage.open", {
      title,
      place,
      elements: [
        { id: "where", type: "input", label: "Where?" },
        { id: "why", type: "input", label: "Why?" },
        { id: "book", type: "button", label: "Book" },
      ],
    });
    if (place === "grid") {
      await stands(title);
      await page.waitForTimeout(400);
      await toFront();
    }
    const written = (text) =>
      page.waitForFunction((text) => {
        const line = document.activeElement;
        return line?.dataset.ippNativeText && line.value === text;
      }, text);
    await press("edit:where", place === "shell" && form.stage);
    await written("");
    let where = "Oslo";
    await page.keyboard.type(where, { delay: 30 });
    if (before) {
      // The window in front closes while the user types on the card.
      const gone = send(before, "stage.close")
        .then(() =>
          page.waitForFunction(
            () =>
              !window.frame.scene.areas.some((a) => a.title === "Trip grid"),
          ),
        )
        .then(() => true);
      while (!(await Promise.race([gone, page.waitForTimeout(300)]))) {
        await page.keyboard.type("o");
        where += "o";
      }
      await written(where);
    }
    await page.keyboard.press("Enter");
    await page.keyboard.type("a fair and a talk", { delay: 40 });
    await written("a fair and a talk");
    // A press takes along what is in the line, and a field starts with its text.
    await press("edit:where", place === "shell" && form.stage);
    await written(where);
    await page.keyboard.type("!");
    await written(`${where}!`);
    await press("press:book", place === "shell" && form.stage);
    assert.equal(
      await prompted(new RegExp(`^On your Stage "${title}"`)),
      `On your Stage "${title}" (${form.stage}): pressed "Book"\nWhere?: ${where}!\nWhy?: a fair and a talk`,
    );
    // This agent never says what became of it, so nobody knows.
    await waitForPress(
      desk,
      "press:book",
      "unknown",
      place === "shell" && form.stage,
    );
    before = form.stage;
  }
  await send(before, "stage.close");

  // Accepted is not completed. A pressed control stays down until its agent
  // has said what became of it, on every screen of the login.
  const other = await room(t, "#world", { server: desk.server, as: desk });
  await other.refresh();
  // The window of the chat would stand in front of it.
  await desk.key("c");
  const release = await send(service, "stage.open", {
    title: "Release",
    elements: [
      { id: "tests", type: "progress", label: "Tests", done: 3, total: 5 },
      { id: "ship", type: "button", label: "Ship it", emphasis: "high" },
      { id: "undo", type: "button", label: "Undo the last one" },
      { id: "clean", type: "button", label: "Clean up" },
    ],
  });
  const floor = await (await stands("Release")).jsonValue();
  // The agent counts these steps, so they are only claimed.
  assert.deepEqual([floor.work.done, floor.work.total], [3, 5]);
  // The Stage waits once, in front of the next thing to do and of the panel,
  // where a path can end.
  assert.deepEqual(
    floor.waits.map((w) => [w.id, w.row]),
    [[release.stage, 2]],
  );
  const [{ column }] = floor.waits;
  assert.ok(column >= 1 && column < floor.width - 1, String(column));
  await page.waitForTimeout(400);
  await toFront();
  const both = (action, press) =>
    Promise.all([desk, other].map((d) => waitForPress(d, action, press)));
  await both("press:ship", null);
  await shot("press-rest");
  await chat(
    `presses ${JSON.stringify([
      { updates: [{ id: "ship", press: "working" }], ask: true },
      { updates: [{ id: "undo", press: "failed", reason: "No access" }] },
      { hold: true },
    ])}`,
  );
  await press("press:ship");
  await both("press:ship", "held");
  await shot("press-held");
  await page.waitForFunction(
    () =>
      !window.frame.scene.areas.find((a) => a.title === "Release").waits.length,
  );
  // The turn has ended, but its agent goes on. A second press is a mistake.
  await prompted(/^On your Stage "Release" .*: pressed "Ship it"/);
  await both("press:ship", "held");
  await press("press:ship");
  await send(release.stage, "stage.update", {
    set: [
      { id: "ship", press: "done" },
      { id: "tests", done: 5 },
    ],
  });
  await both("press:ship", "done");
  await shot("press-done");
  const orders = async (label) =>
    (await desk.call(address, "chat.history")).messages.filter((m) =>
      m.prompt?.startsWith(
        `On your Stage "Release" (${release.stage}): pressed "${label}"`,
      ),
    ).length;
  assert.equal(await orders("Ship it"), 1);
  // What failed says why. What was done before is over with the next press.
  await press("press:undo");
  const [failed] = await both("press:undo", "failed");
  assert.equal(failed.tip, "No access");
  await both("press:ship", null);
  await reads(/button "Undo the last one" · press failed · reason No access/);
  await shot("press-failed");
  // The agent stops in the middle, and a screen comes back meanwhile.
  await press("press:clean");
  await both("press:clean", "held");
  await other.page.reload();
  await other.refresh();
  await both("press:clean", "held");
  const talk = conversation(desk, address);
  await talk.until(
    ({ messages }) => messages.at(-1).text?.includes("Half an answer."),
    "Half an answer",
  );
  await talk.stop();
  await both("press:clean", "unknown");
  await both("press:undo", "failed");
  await shot("press-unknown");
  if (pages)
    await other.page.screenshot({ path: join(pages, "press-other.png") });
  await other.page.reload();
  await other.refresh();
  await both("press:clean", "unknown");
  assert.deepEqual([...desk.failures, ...other.failures], []);
});

test("the agent in the message line hears what the user says, and its answer comes back", {
  timeout: 240000,
}, async (t) => {
  const historyHome = await mkdtemp(join(tmpdir(), "aos-voice-chat-"));
  t.after(() => rm(historyHome, { recursive: true, force: true }));
  const desk = await semanticDesk(t, {
    voice: true,
    chatFixture: true,
    historyHome,
    init: () => {
      navigator.mediaDevices.getUserMedia = async () =>
        new AudioContext().createMediaStreamDestination().stream;
      window.RTCPeerConnection = class {
        addTrack() {}
        createOffer() {
          return {
            sdp: "v=0\r\ns=browser-fixture-partner\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n",
          };
        }
        setLocalDescription(offer) {
          this.localDescription = offer;
        }
        setRemoteDescription() {
          this.connectionState = "connected";
          this.onconnectionstatechange();
        }
        close() {}
      };
    },
  });
  const { page } = desk;
  /** A conversation once it has answered this many messages. */
  const answered = async (address, turns) => {
    let messages;
    for (let n = 0; n < 200; n++) {
      ({ messages } = await desk.call(address, "chat.history"));
      if (messages.filter((m) => m.status === "completed").length >= turns)
        return messages;
      await page.waitForTimeout(100);
    }
    assert.fail(JSON.stringify(messages));
  };
  const floorOf = ({ areas }, owner) =>
    areas.find((a) => a.owner === owner).address;

  await desk.key("c");
  const first = await startChat(desk);
  await desk.call(first, "chat.send", { prompt: "chat-fixture: Typed" });
  await answered(first, 1);
  await page.keyboard.press("Escape");
  await page.keyboard.press("v");
  await page.waitForSelector('canvas[data-voice="live"]');

  // The words arrive as a message of the user that says how it came.
  const spoken = await answered(first, 2);
  assert.deepEqual(
    spoken.map((m) => [m.prompt ?? m.text, m.spoken ?? false]),
    [
      ["chat-fixture: Typed", false],
      ["Codex received chat-fixture: Typed", false],
      ["chat-fixture: What is in the queue?", true],
      ["Codex received chat-fixture: What is in the queue?", false],
    ],
  );
  const text = await waitForScreen(desk, /What is in the queue/);
  assert.match(
    text,
    /message from the user, spoken "chat-fixture: What is in the queue\?"/,
    text,
  );
  assert.match(text, /message from the user "chat-fixture: Typed"/);
  const { senses, ...scene } = await sensed(
    desk,
    "the voice at the floor of the agent",
    ({ assistant }) => assistant.floor && assistant.moods.length,
  );
  assert.equal(senses.assistant.floor, floorOf(scene, "/apps/chat"));
  const pages = process.env.AOS_TEST_SHOTS;
  if (pages) {
    await desk.key("2");
    await page.waitForTimeout(900);
    await page.screenshot({ path: join(pages, "voice-chat.png") });
  }

  // The next words go where the message line went. The voice agent has heard
  // the answer of the first one, and could not reach it from there.
  const second = await startChat(desk);
  assert.notEqual(second, first);
  const [passed] = await answered(second, 1);
  assert.deepEqual(
    [passed.prompt, passed.spoken],
    [
      "chat-fixture: The other one: completed: Codex received chat-fixture: What is in the queue?. Late words: elsewhere. You: ready",
      true,
    ],
  );
  assert.equal((await answered(first, 2)).length, 4);

  // With no agent in the message line it speaks for nobody in Chat.
  await desk.press("menu:agents");
  await desk.press("window:" + floorOf(desk.current.scene, "/apps/ops"));
  const alone = await sensed(
    desk,
    "the voice where the user looks",
    ({ assistant }) => assistant.moods && !assistant.floor,
  );
  assert.equal(alone.voice, "live");
  assert.equal((await answered(second, 1)).length, 2);
  assert.deepEqual(desk.failures, []);
});

test("a Stage that cannot be drawn says so in the frame of the Shell, and nothing else ends", {
  timeout: 240000,
}, async (t) => {
  const historyHome = await mkdtemp(join(tmpdir(), "aos-broken-stage-"));
  t.after(() => rm(historyHome, { recursive: true, force: true }));
  const desk = await semanticDesk(t, {
    route: light,
    chatFixture: true,
    historyHome,
    // No known content fails any more, so let the application that draws the
    // Stages fail on purpose.
    apps({ stages }) {
      const [name] = Object.keys(stages.files).filter((f) =>
        /@app\/stages@[^/]*\/view\.js$/.test(f),
      );
      const draw = "async draw(ctx, screen) {";
      const source = stages.files[name];
      assert.equal(source.split(draw).length, 2);
      stages.files[name] = source.replace(
        draw,
        `${draw} if (this.tree.get("fault")) throw Error("A block has no place");
        if (this.tree.get("slow")) {
          console.log("A slow layout");
          for (const end = Date.now() + 10000; Date.now() < end; );
        }`,
      );
    },
  });
  const { page } = desk;
  const pages = process.env.AOS_TEST_SHOTS;
  const shot = async (name) => {
    if (!pages) return;
    // What closes or comes fades for a moment.
    await page.waitForTimeout(1500);
    await page.screenshot({ path: join(pages, `${name}.png`) });
  };
  await desk.key("c");
  const address = await startChat(desk);
  const send = async (to, type, payload = {}) =>
    fixtureTurn(desk, address, `send ${to} ${type} ${JSON.stringify(payload)}`);
  await operatorChange(desk, "/server", {
    op: "approve",
    id: (await fixtureTurn(desk, address, "request role stage-presenter")).id,
  });
  const open = (title, elements) =>
    send("/local/stages", "stage.open", { title, elements });
  const text = (id, label) => ({ id, type: "text", label });
  const labels = (...expected) =>
    page
      .waitForFunction(
        (expected) => {
          const shown = window.frame.scene.overlay.parts.map((p) => p.label);
          return expected.every((label) => shown.includes(label));
        },
        expected,
        { timeout: 60000 },
      )
      .catch(async (error) => {
        await desk.refresh();
        const { overlay, areas } = desk.current.scene;
        const shown = overlay.parts.flatMap((p) => p.label ?? []);
        throw Error(JSON.stringify({ shown, areas }), { cause: error });
      });
  const floor = (title, state) =>
    page.waitForFunction(
      ([title, state]) =>
        window.frame.scene.areas.find(
          (a) => a.title === title && a.state === state,
        ),
      [title, state],
      { timeout: 60000 },
    );
  const reason = ["This could not be drawn.", "A block has no place"];

  // One that never was on the screen, and one that breaks with a change.
  await open("Never", [text("fault", "Lost")]);
  await labels(...reason);
  const good = await open("Report", [text("note", "All is well.")]);
  await floor("Report", null);
  await waitForScreen(desk, /stage "Never" · from [^\n]*could not be drawn/);
  // The cross in the header of its panel is nearly white. The floor is not.
  const cross = await (
    await page.waitForFunction(() => {
      const { x, y, width, height } =
        window.frame.scene.controls.find(
          (c) => c.application === "/apps/stages" && c.action === "close",
        ) ?? {};
      return width && { x, y, width, height };
    })
  ).jsonValue();
  const crossed = async (there) => {
    for (let n = 0; n < 100; n++) {
      if ((await brightness(page, cross, 190)).bright > 0 === there) return;
      await page.waitForTimeout(100);
    }
    assert.fail(there ? "Its panel is not there" : "Its panel is still there");
  };
  await crossed(true);
  await send(good.stage, "stage.update", {
    base: good.base,
    set: [text("fault", "Lost")],
  });
  await floor("Report", "error");
  await waitForScreen(desk, /stage "Report" · from [^\n]*could not be drawn/);
  // Its floor is empty, and both have a card of the Shell.
  await page.waitForFunction((stage) => {
    const { areas, controls } = window.frame.scene;
    const { address } = areas.find((a) => a.title === "Report");
    return (
      controls.some((c) => c.stage === stage && c.action === "close") &&
      !controls.some((c) => c.application && c.address === address)
    );
  }, good.stage);
  await crossed(false);
  await shot("stage-failed");

  // The next change that can be drawn is drawn, on the same floor.
  const better = await send(good.stage, "stage.update", { remove: ["fault"] });
  await floor("Report", null);
  await crossed(true);
  await shot("stage-restored");

  // Everything else goes on, also after the page is loaded again.
  await send(good.stage, "stage.update", {
    base: better.base,
    set: [text("fault", "Lost")],
  });
  await floor("Report", "error");
  await page.reload();
  await desk.refresh();
  await labels(...reason);
  const read = await send(good.stage, "stage.read", { id: "note" });
  assert.equal(read.elements[0].label, "All is well.");
  await send(good.stage, "stage.update", { remove: ["fault"] });
  await floor("Report", null);
  await waitForScreen(desk, /text "All is well\."/);

  // One that takes long to lay out does not hold up the camera.
  const slow = page.waitForEvent("console", {
    predicate: (message) => message.text() === "A slow layout",
    timeout: 60000,
  });
  await open("Slow", [text("slow", "At last")]);
  await slow;
  await desk.refresh();
  const { view } = desk.current.scene;
  await desk.key("ArrowLeft");
  assert.notDeepEqual(desk.current.scene.view, view);
  assert.ok(!desk.current.scene.areas.some((a) => a.title === "Slow"));
  await floor("Slow", null);
  await waitForScreen(desk, /text "At last"/);

  const close = page.waitForFunction(() =>
    window.frame.scene.controls.find((c) => c.stage && c.action === "close"),
  );
  const { x, y, width, height } = await (await close).jsonValue();
  await page.mouse.click(x + width / 2, y + height / 2);
  await page.waitForFunction(
    () => !window.frame.scene.controls.some((c) => c.stage),
  );
  assert.deepEqual(desk.failures, []);
});

test("content that used to end the Shell stands on the grid", {
  timeout: 240000,
}, async (t) => {
  const historyHome = await mkdtemp(join(tmpdir(), "aos-stage-content-"));
  t.after(() => rm(historyHome, { recursive: true, force: true }));
  const desk = await semanticDesk(t, {
    route: light,
    chatFixture: true,
    historyHome,
  });
  const { page } = desk;
  await desk.key("c");
  const address = await startChat(desk);
  const send = async (to, type, payload = {}) =>
    fixtureTurn(desk, address, `send ${to} ${type} ${JSON.stringify(payload)}`);
  await operatorChange(desk, "/server", {
    op: "approve",
    id: (await fixtureTurn(desk, address, "request role stage-presenter")).id,
  });
  const graph = "flowchart LR\n a --> b";
  const { stage, base } = await send("/local/stages", "stage.open", {
    title: "Everything",
    elements: [
      { id: "v1.0", type: "graph", label: "Old", graph, size: "small" },
      { id: "v1_0", type: "graph", label: "New", graph, size: "small" },
    ],
  });
  assert.ok(stage);
  const change = async (elements) => {
    const { conflicts } = await send(stage, "stage.update", {
      base,
      set: elements,
    });
    assert.equal(conflicts, undefined);
  };
  await change([{ id: "v1.0/a", label: "C:\\logs\\" }]);
  const volumes = await (
    await page.waitForFunction(() => {
      const found = window.frame.scene.controls.filter(
        (c) => c.application === "/apps/stages" && c.volume,
      );
      return found.length === 4 && found;
    })
  ).jsonValue();
  assert.equal(new Set(volumes.map((c) => c.action)).size, 4);
  await waitForScreen(desk, /\["C:\\logs#92;"\]/);
  // More than 64 KiB in bytes and far less in characters. A new screen gets
  // all of it at once.
  for (let i = 0; i < 6; i++)
    await change([
      { id: `p${i}`, type: "text", label: "パーサー。".repeat(1000) },
    ]);
  await page.reload();
  await desk.refresh();
  await page.waitForFunction(() => {
    const { areas, controls } = window.frame.scene;
    return (
      areas.some((a) => a.title === "Everything") &&
      controls.some(
        (c) => c.application === "/apps/stages" && c.action === "scroll",
      )
    );
  });
  assert.deepEqual(desk.failures, []);
});

test("an application that fails is one application that fails", {
  timeout: 240000,
}, async (t) => {
  const faulty = "/apps/faulty";
  const desk = await semanticDesk(t, {
    chatFixture: true,
    route: "#app/faulty",
    async apps(apps) {
      apps.faulty = JSON.parse(
        await compileUI("browser", "scripts/js/fixtures/faulty-app"),
      );
    },
  });
  const { page } = desk;
  await desk.key("c");
  await startChat(desk);
  const editor = shellEditor(desk);
  await editor.fill("Not sent yet");
  const said = (text) =>
    page.waitForFunction(
      (text) =>
        window.frame.scene.overlay.parts.some((p) => p.label === text) &&
        window.frame.scene.controls.find((c) => c.action.startsWith("clear:")),
      text,
      { timeout: 60000 },
    );
  const clear = async () => {
    await desk.refresh();
    const { action } = desk.current.scene.controls.find((c) =>
      c.action.startsWith("clear:"),
    );
    await desk.press(action);
  };
  // Pressing it takes the keyboard from Chat, whose draft has to wait there.
  for (const fault of ["throw", "large", "surface", "crash"]) {
    await desk.refresh();
    const control = desk.current.scene.controls.find(
      (c) => c.application === faulty && c.action === fault,
    );
    assert.ok(control, fault);
    await page.mouse.click(
      control.x + control.width / 2,
      control.y + control.height / 2,
    );
    if (fault === "crash") {
      // Its next press ends the worker. The floor says so instead of a notice.
      await desk.refresh();
      await desk.press("throw");
      await page.waitForFunction(
        (owner) =>
          !window.frame.scene.controls.some((c) => c.application === owner),
        faulty,
      );
      await desk.refresh();
      assert.ok(
        !desk.current.scene.controls.some((c) => c.action.startsWith("clear:")),
      );
      continue;
    }
    await said("That did not work");
    await clear();
  }
  // It goes when the user closes it, although it cannot do that itself.
  await desk.press("menu:agents");
  await desk.refresh();
  const own = desk.current.scene.areas.find((a) => a.owner === faulty);
  await desk.press(`close:${own.address}`);
  await page.waitForFunction(
    (owner) => !window.frame.scene.areas.some((a) => a.owner === owner),
    faulty,
  );
  await desk.refresh();
  const { action } = desk.current.scene.controls.find((c) =>
    c.action.startsWith("agent:"),
  );
  await desk.press(action);
  await desk.refresh();
  assert.equal(await editor.inputValue(), "Not sent yet");
  assert.deepEqual(desk.failures, []);
});

test("the Shell outlives a lost link and takes up what changed meanwhile", {
  timeout: 300000,
}, async (t) => {
  const historyHome = await mkdtemp(join(tmpdir(), "aos-lost-link-"));
  t.after(() => rm(historyHome, { recursive: true, force: true }));
  let wire, direct;
  const desk = await semanticDesk(t, {
    route: light,
    chatFixture: true,
    historyHome,
    async through(server) {
      direct = server;
      wire = await cable(server.url);
      t.after(wire.close);
      return { ...server, url: wire.url };
    },
  });
  const { page } = desk;
  const shot = async (name) => {
    const pages = process.env.AOS_TEST_SHOTS;
    if (pages) await page.screenshot({ path: join(pages, `${name}.png`) });
  };
  const said = (text, there = true) =>
    page.waitForFunction(
      ([text, there]) =>
        window.frame.scene.overlay.parts.some((p) =>
          p.label?.startsWith(text),
        ) === there,
      [text, there],
      { timeout: 60000 },
    );
  const back = () =>
    page.evaluate(() => window.dispatchEvent(new Event("online")));
  const titles = async () => {
    await desk.refresh();
    return desk.current.scene.areas.map((a) => a.title).sort();
  };
  const appear = (...expected) =>
    page.waitForFunction(
      (expected) =>
        String(window.frame.scene.areas.map((a) => a.title).sort()) ===
        expected,
      String(expected.sort()),
      { timeout: 60000 },
    );

  await desk.key("c");
  const address = await startChat(desk);
  await operatorChange(desk, "/server", {
    op: "approve",
    id: (await fixtureTurn(desk, address, "request role stage-presenter")).id,
  });
  // The same agent goes on for another client, which keeps its link.
  const other = await clientWithoutScreen(desk, direct);
  const send = (to, type, payload) =>
    fixtureTurn(
      other,
      address,
      `send ${to} ${type} ${JSON.stringify(payload)}`,
    );
  const open = (title, label) =>
    send("/local/stages", "stage.open", {
      title,
      elements: [{ id: "note", type: "text", label }],
    });
  const report = await open("Report", "Before");
  const gone = await open("Gone", "Not for long");
  await appear("Chat", "Gone", "Ingest", "Report");
  const editor = shellEditor(desk);
  await desk.refresh();
  await editor.fill("Still there?");

  wire.cut();
  await said("Connection lost");
  // Everything is still there, and nobody hears that a message was sent.
  assert.deepEqual(await titles(), ["Chat", "Gone", "Ingest", "Report"]);
  await editor.press("Enter");
  await said("Not sent, no connection");
  await editor.wait("Still there?");
  await shot("link-lost");
  // One can still look around. From here all of the next Stages can be seen.
  const { view } = desk.current.scene;
  await page.mouse.move(60, 300);
  await page.mouse.wheel(0, 900);
  await page.waitForFunction(
    (height) => window.frame.scene.view.at(-1) > 1.5 * height,
    view.at(-1),
  );

  await send(report.stage, "stage.update", {
    base: report.base,
    set: [{ id: "note", type: "text", label: "After" }],
  });
  await send(gone.stage, "stage.close", {});
  await open("New", "While you were away");

  wire.plug();
  await back();
  await said("Connection lost", false);
  await appear("Chat", "Ingest", "New", "Report");
  await waitForScreen(desk, /text "After"/);
  await waitForScreen(desk, /text "While you were away"/);
  await shot("link-restored");
  await editor.press("Enter");
  await editor.wait("");
  await waitForScreen(
    desk,
    /message from the user "Still there\?"\n[^\n]* reply from Codex/,
  );
  const { messages } = await desk.call(address, "chat.history");
  assert.equal(messages.filter((m) => m.prompt === "Still there?").length, 1);
  // One subscription, so one of everything that arrives from now on.
  const last = await open("Last", "Only once");
  await appear("Chat", "Ingest", "Last", "New", "Report");
  await send(last.stage, "stage.update", {
    base: last.base,
    set: [{ id: "note", type: "text", label: "Changed once" }],
  });
  const now = await waitForScreen(desk, /text "Changed once"/);
  assert.equal(now.match(/text "Changed once"/g).length, 1);

  // Nothing arrives, and nobody says that the link is gone. The page notices
  // by itself. The cut stands for the server, which has to notice as well: it
  // admits the same page only once.
  wire.silence();
  await said("Connection lost");
  wire.cut();
  wire.plug();
  await back();
  await said("Connection lost", false);
  assert.deepEqual(await titles(), ["Chat", "Ingest", "Last", "New", "Report"]);
  assert.deepEqual(desk.failures, []);

  // Another server does not know this login.
  const stranger = await startAppServer();
  t.after(stranger.close);
  wire.cut();
  await said("Connection lost");
  wire.plug(stranger.url);
  await back();
  await page.waitForSelector("#status a:visible");
  assert.match(
    await page.locator("#status").textContent(),
    /Your login has ended\. Sign in again\./,
  );
});

test("a voice conversation sees, marks and asks on its caller's screen, and forgets it afterwards", {
  timeout: 240000,
}, async (t) => {
  const historyHome = await mkdtemp(join(tmpdir(), "aos-voice-screen-"));
  t.after(() => rm(historyHome, { recursive: true, force: true }));
  // Only the media peer is simulated. The provider, its tools, the approval
  // and the screen are the real ones.
  const desk = await semanticDesk(t, {
    voice: true,
    chatFixture: true,
    historyHome,
    init: () => {
      navigator.mediaDevices.getUserMedia = async () =>
        new AudioContext().createMediaStreamDestination().stream;
      window.RTCPeerConnection = class {
        addTrack() {}
        createOffer() {
          return {
            sdp: "v=0\r\ns=browser-fixture-screen\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n",
          };
        }
        setLocalDescription(offer) {
          this.localDescription = offer;
        }
        setRemoteDescription() {
          this.connectionState = "connected";
          this.onconnectionstatechange();
        }
        close() {}
      };
    },
  });
  const { page } = desk;
  const requests = () =>
    desk.worker().evaluate(async () => {
      const runtime = globalThis.testHost;
      const service = runtime.entries.get("/local/access");
      const { pending } = await runtime.rpc(
        service,
        "/local/_auth",
        "auth.access.read",
        { host: "/server", args: {} },
      );
      return pending;
    });
  const approve = async (count) => {
    for (let approved = 0, n = 0; approved < count && n < 200; n++) {
      const open = await requests();
      for (const { id } of open) {
        await operatorChange(desk, "/server", { op: "approve", id });
        approved++;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const noted = (label) =>
    page.waitForFunction(
      (label) =>
        window.frame.scene.overlay.marks?.some((p) => p.label === label),
      label,
    );
  await page.keyboard.press("v");
  await page.waitForSelector('canvas[data-voice="live"]');
  await approve(3);
  await noted("Almost full");
  // The agent has no floor here, so its frame comes without a line.
  const { senses } = await sensed(
    desk,
    "a frame",
    ({ pointing }) => pointing.things.length === 1,
  );
  assert.equal(senses.pointing.from, undefined);
  assert.equal(
    senses.assistant.floor,
    senses.pointing.things[0].area,
    "it goes to what it points at",
  );
  const option = await (
    await page.waitForFunction(() =>
      window.frame.scene.controls.find((c) => c.action === "pick:how:1"),
    )
  ).jsonValue();
  // The card stands beside the element it asks about.
  await page.waitForFunction(() =>
    window.frame.scene.controls.some(
      (c) => c.tip === "Voice is reading your screen",
    ),
  );
  const pages = process.env.AOS_TEST_SHOTS;
  if (pages) await page.screenshot({ path: join(pages, "voice-card.png") });
  await page.waitForTimeout(450);
  await page.mouse.click(
    option.x + option.width / 2,
    option.y + option.height / 2,
  );
  await noted('chose for "Which first?": Archive');
  // Pressing something else keeps the conversation. Escape ends it, and the
  // agent leaves this login with it.
  assert.equal(await page.getAttribute("canvas", "data-voice"), "live");
  await page.keyboard.press("Escape");
  await page.waitForSelector('canvas[data-voice="idle"]');
  // Approvals belong to the operator, so the next call needs none.
  await page.keyboard.press("v");
  await page.waitForSelector('canvas[data-voice="live"]');
  await noted("Almost full");
  assert.equal((await requests()).length, 0);
  assert.deepEqual(desk.failures, []);
});
