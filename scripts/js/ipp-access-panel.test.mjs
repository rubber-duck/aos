// Draws the Access control panel with IPP and uses it like a person would.
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import { accessState } from "./fixtures/access-state.mjs";

const root = resolve(import.meta.dirname, "../..");
const ipp = resolve(process.env.IPP_ROOT ?? "../ipp");
const app = resolve("work/ipp-app/browser");
const systems =
  "animation asset-dependencies lifecycle-publisher canvas gui gui-layout world-attachment hierarchy look-at final-propagation geometry surface"
    .split(" ")
    .map((name) => `ipp.${name}`);
let browser;
let bundle;

before(async () => {
  const [{ outputFiles }, chrome] = await Promise.all([
    build({
      stdin: {
        contents: `
          export * from "./apps/ipp/grid/access-panel.jsx";
          export { accessDesk } from "./apps/ipp/web/access-desk.mjs";
          export { iconFont } from "./apps/ipp/web/icons.mjs";
          export { attachCanvasGuiInput } from "@ipp/react/gui";`,
        resolveDir: root,
      },
      format: "esm",
      write: false,
      bundle: true,
      jsx: "automatic",
      nodePaths: [join(ipp, "node_modules")],
      alias: { "grid-wasm": resolve("work/ipp-grid/lattice.js") },
      define: { "process.env.NODE_ENV": '"production"' },
    }),
    chromium.launch({ args: ["--enable-unsafe-swiftshader"] }),
  ]);
  bundle = outputFiles[0].text;
  browser = chrome;
});
after(() => browser?.close());

/** Runs in the page. The host answers every message with the same state. */
async function start({ states, systems, reduced }) {
  const load = (path) => import(path);
  const { createAccessPanel, panelSize, accessDesk, iconFont, ...gui } =
    await load("/panel.js");
  const contract = await load("/ipp/generated.js");
  const { createWorkerHost } = await load("/ipp/worker.js");
  const canvas = document.querySelector("canvas");
  const size = panelSize(innerWidth, innerHeight);
  Object.assign(canvas, size);
  const owner = createWorkerHost(
    new URL("/ipp/wasm-worker.js", location),
    new URL("/ipp/runtime.wasm", location),
    contract.MAX_MESSAGE_BYTES,
    { canvas: canvas.transferControlToOffscreen() },
  );
  const host = await contract.IppHostClient.connectTransport(owner.connect());
  const surface = await host.presentation.surface();
  const { reference } = await host.createWorld({ selectedSystems: systems });
  const world = await host.openWorld(reference);
  const file = await fetch("/shure-tech-mono.ippf");
  const font = await world.createAsset(17, await file.arrayBuffer());
  const icons = await world.createAsset(17, iconFont());
  const panel = createAccessPanel(host, world, contract, {
    font: font.source,
    icons: icons.source,
    reduced,
    close: () => {
      window.shut = true;
    },
    // Here whatever IPP has counts as read. A secure World asks IPP.
    stated(it) {
      window.stated = it;
      desk.seen(it.question);
    },
  });
  window.sent = [];
  let turn = Promise.resolve();
  const desk = accessDesk({
    post(message) {
      if (message.op !== "read") window.sent.push(message);
      setTimeout(() => desk.receive({ state: states[message.scope] }), 5);
    },
    changed() {
      turn = turn.then(async () => {
        await panel.render(desk.page(), size);
      });
    },
  });
  desk.receive({
    count: 2,
    counts: { "/local": 2, "/server": 0 },
    changed: "/local",
    version: 1,
  });
  desk.open();
  await new Promise((done) => setTimeout(done, 50));
  await turn;
  const output = { kind: "canvas", world: reference };
  const binding = await host.setRootOutput(output, {
    ...size,
    devicePixelRatio: 1,
  });
  const view = await host.presentation.select(surface, binding);
  gui.attachCanvasGuiInput(canvas, await host.input.open(view), {
    wheelStep: 100,
    onError: (error) => reportError(error),
  });
  window.desk = desk;
  /** Everything has been drawn that has been asked for. */
  window.drawn = async () => {
    await new Promise((done) => setTimeout(done, 20));
    await turn;
    for (let i = 0; i < 2; i++)
      await host.presentation.frame(view, { afterOutputs: [output] });
  };
  await window.drawn();
}

async function open(t, { width, height, reduced = true }) {
  const states = { "/local": accessState(), "/server": accessState() };
  states["/server"].remote = true;
  const page = await browser.newPage({ viewport: { width, height } });
  t.after(() => page.close());
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.stack));
  page.on("console", (message) => {
    if (message.type() === "error" && !/404/.test(message.text()))
      errors.push(message.text());
  });
  // Browsers only trust a page of this name as if it were served securely.
  await page.route("http://panel.localhost/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/")
      return route.fulfill({
        contentType: "text/html",
        body: `<body style="margin:0;height:100vh;display:grid;place-content:center"><canvas tabindex="0"></canvas>`,
      });
    if (pathname === "/panel.js")
      return route.fulfill({ contentType: "text/javascript", body: bundle });
    return route.fulfill({ path: app + pathname });
  });
  await page.goto("http://panel.localhost/");
  await page.evaluate(start, { states, systems, reduced });
  const drawn = () => page.evaluate(() => window.drawn());
  const ui = {
    page,
    errors,
    drawn,
    /** Presses a point of the panel. */
    async press(x, y) {
      const at = await page.locator("canvas").boundingBox();
      await drawn();
      await page.mouse.move(at.x + x, at.y + y, { steps: 2 });
      await drawn();
      await page.mouse.down();
      await drawn();
      await page.mouse.up();
      await drawn();
    },
    /** A request can be decided once IPP has its text and its buttons. */
    async read() {
      const { required, choices } = await (
        await page.waitForFunction(() => {
          const { question, required, choices } = window.stated ?? {};
          return (
            question &&
            question === window.desk.page().question && {
              required: required.map(String),
              choices: choices.map(String),
            }
          );
        })
      ).jsonValue();
      const buttons = await page.evaluate(
        () => window.desk.page().detail.bar.actions.length,
      );
      assert.equal(required.length, 1);
      assert.equal(new Set([...required, ...choices]).size, 1 + buttons);
    },
    /** What the page says about itself. */
    state: () =>
      page.evaluate(() => {
        const { tabs, list, detail, scopes } = window.desk.page();
        const now = (all) => all?.find((item) => item.current);
        const all = (blocks) =>
          (blocks ?? []).flatMap((b) => [b, ...all(b.blocks)]);
        return {
          tab: now(tabs).name,
          scope: now(scopes).id,
          item: now(list?.items)?.title,
          open: all(detail?.blocks)
            .filter((b) => b.kind === "fold" && b.open)
            .map((b) => b.title),
          values: Object.fromEntries(
            all(detail?.blocks)
              .filter((b) => "value" in b || "checked" in b)
              .map((b) => [b.id, b.value ?? b.checked]),
          ),
          shared: detail?.bar?.option?.checked,
          sent: window.sent,
          shut: !!window.shut,
        };
      }),
    /** The first value of `state` that passes `check`. */
    async until(name, check) {
      let last;
      // IPP takes one letter at a time and draws in between.
      for (let i = 0; i < 160; i++) {
        last = await ui.state();
        if (check(last)) return last;
        await page.waitForTimeout(50);
      }
      assert.deepEqual(errors, []);
      assert.fail(`${name}: ${JSON.stringify(last)}`);
    },
    async type(text) {
      // Text goes to an input of the page, which follows the focus in IPP.
      await page.waitForFunction(() =>
        /INPUT|TEXTAREA/.test(document.activeElement?.tagName),
      );
      await drawn();
      await page.keyboard.type(text, { delay: 15 });
    },
  };
  return ui;
}
const desktop = { width: 1280, height: 800 };
const phone = { width: 390, height: 844 };

test("requests are chosen and decided with the mouse", async (t) => {
  const { press, read, until, page, drawn, errors } = await open(t, desktop);
  await press(150, 245);
  await until("choose", ({ item }) => item === "/apps/chat");
  await press(150, 175);
  await until("choose", ({ item }) => item === "/apps/build-watch");
  // Approve without sharing, between Deny and Approve and share.
  await read();
  await press(660, 680);
  const { sent } = await until("decide", ({ sent }) => sent.length === 1);
  assert.equal(sent[0].op, "approve");
  assert.equal(sent[0].id, "one");
  assert.equal(sent[0].delegable, false);
  await press(385, 680);
  const [, denied] = (await until("deny", ({ sent }) => sent.length === 2))
    .sent;
  assert.equal(denied.op, "deny");
  await page.mouse.move(900, 400);
  await page.mouse.wheel(0, 900);
  await drawn();
  await drawn();
  // The last thing in the request is at the bottom now.
  await press(400, 606);
  await until("details", ({ open }) => open.includes("Details"));
  await press(1003, 28);
  await until("close", ({ shut }) => shut);
  assert.deepEqual(errors, []);
});

test("a role is chosen with the keyboard and shared on purpose", async (t) => {
  const { press, until, page, drawn, errors } = await open(t, desktop);
  await press(195, 70);
  await until("tab", ({ tab }) => tab === "Assignments");
  await press(150, 196);
  await until("actor", ({ item }) => item === "/apps/chat");
  // Opens the menu, goes to the second role and takes it.
  await press(600, 334);
  for (const key of ["ArrowDown", "ArrowDown", "Enter"]) {
    await page.keyboard.press(key);
    await drawn();
  }
  await until("role", ({ values }) => values.role === "role:progress-reporter");
  await press(331, 678);
  await until("share", ({ shared }) => shared === true);
  // Its words do the same as its box.
  await press(400, 672);
  await until("share", ({ shared }) => shared === false);
  await press(331, 678);
  await until("share", ({ shared }) => shared === true);
  await press(945, 680);
  const { sent } = await until("assign", ({ sent }) => sent.length === 1);
  const { op, subject, role, delegable } = sent[0];
  assert.deepEqual(
    { op, subject, role, delegable },
    {
      op: "assign",
      subject: "id:chat",
      role: "role:progress-reporter",
      delegable: true,
    },
  );
  assert.deepEqual(errors, []);
});

test("a new role is typed, ticked and sent", async (t) => {
  const { press, until, type, page, errors } = await open(t, desktop);
  await press(290, 70);
  await until("tab", ({ tab }) => tab === "Roles");
  await press(120, 120);
  await until("form", ({ values }) => values.name === "");
  await press(600, 213);
  await type("notes");
  await until("name", ({ values }) => values.name === "notes");
  await page.keyboard.press("Tab");
  await until("name", ({ values }) => values.name === "notes");
  await type("Post");
  await until("note", ({ values }) => values.note === "Post");
  await press(331, 515);
  await until("tick", ({ values }) => values["action/get-state"] === true);
  await press(945, 680);
  const { sent } = await until("create", ({ sent }) => sent.length === 1);
  const { name, note, target, actions } = sent[0];
  assert.deepEqual(
    { name, note, target, actions },
    {
      name: "notes",
      note: "Post",
      target: "id:chat",
      actions: ["get-state"],
    },
  );
  assert.deepEqual(errors, []);
});

test("a phone reaches what is below the edge", async (t) => {
  const { press, read, until, page, drawn, errors } = await open(t, phone);
  // Approve without sharing has a line of its own.
  await read();
  await press(182, 711);
  const { sent } = await until("decide", ({ sent }) => sent.length === 1);
  assert.equal(sent[0].delegable, false);
  await press(322, 67);
  await until("tab", ({ tab }) => tab === "Approvals");
  await page.mouse.move(190, 200);
  for (let i = 0; i < 3; i++) {
    await page.mouse.wheel(0, 400);
    await drawn();
  }
  await press(182, 770);
  const [, last] = (await until("withdraw", ({ sent }) => sent.length === 2))
    .sent;
  assert.equal(last.op, "revoke-issued");
  assert.equal(last.issued, "issued:1");
  assert.deepEqual(errors, []);
});

test("everything that moves is accepted by IPP", async (t) => {
  const { press, until, page, drawn, errors } = await open(t, {
    ...desktop,
    reduced: false,
  });
  // A refused command ends up among the errors.
  const change = (path) =>
    page.evaluate((path) => {
      const find = (blocks) => {
        for (const b of blocks ?? []) {
          const found = b.id === path ? b : find(b.blocks);
          if (found) return found;
        }
      };
      find(window.desk.page().detail.blocks).press();
    }, path);
  for (const open of [true, false, true]) {
    await change("details");
    await drawn();
    await until("fold", (now) => now.open.includes("Details") === open);
  }
  for (const [x, name] of [
    [195, "Assignments"],
    [290, "Roles"],
    [380, "Approvals"],
    [60, "Requests"],
  ]) {
    await press(x, 70);
    await until("tab", ({ tab }) => tab === name);
  }
  await page.waitForTimeout(400);
  await drawn();
  assert.deepEqual(errors, []);
});
