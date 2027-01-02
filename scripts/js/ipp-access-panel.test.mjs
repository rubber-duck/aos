// Draws the Access control panel with IPP and uses it like a person would.
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { launchBrowser } from "./launch-browser.mjs";
import { picture } from "./picture.mjs";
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
          export * from "./apps/ipp/grid/access-panel.tsx";
          export { accessDesk } from "./apps/ipp/web/access-desk.mjs";
          export { createFonts, fontFiles } from "./apps/ipp/presentation.mjs";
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
    launchBrowser(),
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
  const { createFonts, fontFiles } = gui;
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
  const fonts = await Promise.all(
    fontFiles.map(async (path) => (await fetch(path)).arrayBuffer()),
  );
  const font = await createFonts(world, fonts);
  const icons = await world.createAsset(17, iconFont());
  const panel = createAccessPanel(host, world, contract, {
    font,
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

/** The colors of the panel, by its own pixels. */
async function look({ page, drawn }) {
  await drawn();
  const { x, y } = await page.locator("canvas").boundingBox();
  const at = await picture(page);
  return (left, top) => at(Math.round(x + left), Math.round(y + top));
}

test("one line shows the focus and goes along with it", async (t) => {
  for (const reduced of [true, false]) {
    const ui = await open(t, { ...desktop, reduced });
    let before;
    // What is chosen and written is white, too, but it was there before.
    const line = async () => {
      const at = await look(ui);
      const lit = (x, y) => {
        return Math.min(...at(x, y)) > 200 && !before?.has(`${x} ${y}`);
      };
      const found = [];
      for (let y = 0; y < 735; y++)
        for (let x = 0; x < 1039; x++)
          if (lit(x, y) && lit(x + 1, y) && lit(x, y + 1) && lit(x + 1, y + 1))
            found.push([x, y]);
      return found;
    };
    before = new Set((await line()).map((p) => p.join(" ")));
    await ui.page.locator("canvas").focus();
    const places = [];
    for (let n = 0; n < 4; n++) {
      await ui.page.keyboard.press("Tab");
      // It runs over from the control before, so it is never gone in between.
      if (n) assert.ok((await line()).length > 40, `on its way to ${n}`);
      await ui.page.waitForTimeout(reduced ? 200 : 700);
      const found = await line();
      const [xs, ys] = [0, 1].map((i) => found.map((p) => p[i]));
      const box = [Math.min(...xs), Math.min(...ys)];
      const end = [Math.max(...xs), Math.max(...ys)];
      // Everything of this color lies on the four sides of one rectangle.
      const off = found.filter(
        (p) => !p.some((v, i) => v - box[i] < 4 || end[i] - v < 4),
      );
      assert.ok(found.length > 100, `${found.length} pixels for ${n}`);
      assert.ok(off.length < 12, `${off.length} pixels beside line ${n}`);
      places.push(String([...box, ...end]));
    }
    assert.equal(new Set(places).size, 4, places.join(" "));
    assert.deepEqual(ui.errors, []);
  }
});

test("a decision stays down until its result is known", async (t) => {
  const ui = await open(t, desktop);
  // The rim of the button at the end of the row, a little above its lower side.
  const rim = async (outcome) => {
    await ui.page.evaluate((outcome) => {
      window.pageOf ??= window.desk.page;
      window.desk.page = () => {
        const now = window.pageOf();
        now.detail.bar.actions.at(-1).outcome = outcome;
        return { ...now, busy: outcome === "held" };
      };
      // Any change draws the page again.
      window.desk.key("ArrowDown");
      window.desk.key("ArrowUp");
    }, outcome);
    await ui.page.waitForTimeout(200);
    const at = await look(ui);
    const colors = { white: 0, red: 0 };
    for (let y = 640; y < 710; y++)
      for (let x = 780; x < 1030; x++) {
        const [r, g, b] = at(x, y);
        if (Math.min(r, g, b) > 170) colors.white++;
        if (r > 130 && r > 1.6 * g) colors.red++;
      }
    return colors;
  };
  const rest = await rim(undefined);
  // Only the text of the buttons is white.
  assert.equal(rest.red, 0);
  const held = await rim("held");
  const more = held.white - rest.white;
  assert.ok(more > 300 && held.red === 0, JSON.stringify({ rest, held }));
  const failed = await rim("failed");
  assert.ok(failed.red > 300, JSON.stringify(failed));
  const unknown = await rim("unknown");
  assert.equal(unknown.red, 0);
  // The edges of the letters take a little of the color behind them.
  for (const { white } of [failed, unknown])
    assert.ok(Math.abs(white - rest.white) < 30, `${white}, ${rest.white}`);
  assert.deepEqual(ui.errors, []);
});
