import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { startAppServer } from "./ipp-app-server.mjs";

const bundle = "../../work/ipp-app/native/shell/native";
const { actorThreads } = await import(`${bundle}/actors.mjs`);
const { describeRequest } = await import(`${bundle}/approvals.mjs`);
const { openShell, signIn, startRenderer } = await import(
  `${bundle}/client.mjs`
);
const { readWindowEvents } = await import(`${bundle}/display.mjs`);

test("events of IPP's own window become the Shell's events", () => {
  const event = (kind, code, modifiers, numbers = [], text = "") => {
    const bytes = Buffer.alloc(176);
    [kind, code, modifiers, Buffer.byteLength(text)].forEach((n, i) => {
      bytes.writeUInt32LE(n, i * 4);
    });
    numbers.forEach((n, i) => {
      bytes.writeDoubleLE(n, 16 + i * 8);
    });
    bytes.write(text, 48);
    return bytes;
  };
  const batch = (id, ...events) => {
    const head = Buffer.alloc(9);
    head[0] = 6;
    head.writeUInt32LE(id, 1);
    head.writeUInt32LE(events.length, 5);
    return Buffer.concat([head, ...events]);
  };
  const read = readWindowEvents(
    batch(
      7,
      event(8, 0, 0, [1920, 1280, 2]),
      event(2, 1, 1, [0.5, 0.25]),
      event(5, 2, 0),
      event(5, 16, 0),
      event(5, 13, 0),
      event(6, 0, 0, [], "é"),
      event(9, 0, 0),
    ),
    7,
  );
  assert.deepEqual(read[0], {
    type: "resize",
    width: 960,
    height: 640,
    dpr: 2,
  });
  assert.deepEqual(
    [read[1].type, read[1].x, read[1].y, read[1].shift, read[1].button],
    ["down", 0.5, 0.25, true, 2],
  );
  // Shift+Tab, then select all. A key the Shell has no use for is left out.
  assert.deepEqual(read.slice(2, 5), [
    { type: "key", key: "Tab", shift: true, meta: false },
    { type: "key", key: "a", shift: false, meta: true },
    { type: "text", text: "é" },
  ]);
  assert.equal(read[5].type, "close");
  assert.equal(readWindowEvents(Buffer.from([1, 0]), 7), undefined);
  assert.throws(() => readWindowEvents(batch(8), 7), /Unexpected/);
});

test("an access request cannot dress itself up in the terminal", () => {
  const text = describeRequest({
    subject: { address: "/local/chat/x" },
    target: "/local/worlds",
    role: { name: "world-presenter" },
    permissions: [{ title: "Show", action: "world.show", effect: "Draws." }],
    purpose: "Ask\u001b[2J\r\nApprove? yes",
    reason: "\u202eevil\u2028",
  });
  assert.equal(text.split("\n").at(-1), "  It says: Ask [2J Approve? yes evil");
  assert.equal(text.split("\n").length, 4);
});

test("the native client runs only the apps it was installed with", async (t) => {
  const actors = actorThreads({
    library: "globalThis.ippGrid = { initialize() {} };",
    binary: new ArrayBuffer(8),
    bundled: [{ id: "known", files: { "/a.js": "installed" }, imports: {} }],
    native: {
      files: { "/@ipp/sdk@1.0.0/index.js": "native", "/other.js": "no" },
      imports: { "/@ipp/sdk@1.0.0/index.ts": {} },
    },
    connect: () => assert.fail("Nothing asked for a renderer"),
  });
  t.after(() => actors.close());
  const start = async (build) => {
    const { port1, port2 } = new MessageChannel();
    actors.start({
      source: "globalThis.onmessage = ({ data }) => postMessage(data);",
      channel: port2,
      deferred: true,
    });
    const reply = new Promise((resolve) => {
      port1.onmessage = ({ data }) => resolve(data);
    });
    port1.postMessage({ kind: "start", build });
    return reply;
  };
  const other = await start({ id: "other", files: {}, imports: {} });
  assert.equal(other.kind, "failed");
  assert.match(other.error, /Open it in a browser/);
  // A build that borrows a known name still runs the installed files.
  const { build } = await start({ id: "known", files: { "/a.js": "sent" } });
  assert.deepEqual(build.files, {
    "/a.js": "installed",
    "/@ipp/sdk@1.0.0/index.js": "native",
  });
});

const png = ({ pixels, viewport: { width, height } }) => {
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++)
    Buffer.from(pixels).copy(
      rows,
      y * (width * 4 + 1) + 1,
      y * width * 4,
      (y + 1) * width * 4,
    );
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const ends = Buffer.alloc(8);
    ends.writeUInt32BE(data.length);
    ends.writeUInt32BE(crc32(body), 4);
    return Buffer.concat([ends.subarray(0, 4), body, ends.subarray(4)]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width);
  head.writeUInt32BE(height, 4);
  head.set([8, 6], 8);
  return Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};

test("the Shell runs without a browser: chat, a World an agent asks through, and sign-out", {
  timeout: 240000,
}, async (t) => {
  const historyHome = await mkdtemp(join(tmpdir(), "aos-native-shell-"));
  t.after(() => rm(historyHome, { recursive: true, force: true }));
  const server = await startAppServer(undefined, {
    chatFixture: true,
    historyHome,
  });
  t.after(() => server.close());
  await assert.rejects(signIn(server.url, "wrong"), /did not accept/);
  const { cookie } = await signIn(server.url, server.code);
  const renderer = await startRenderer("work/ipp-app/native/gles_host", {
    egl: process.env.EGL_DIR ?? "/lib64",
  });
  t.after(() => renderer.close());

  const events = [];
  const asked = [];
  let decision;
  let wake = () => {},
    picture,
    frame;
  const display = {
    capture: true,
    show(next) {
      picture = next;
    },
    close() {},
    async *events() {
      for (;;) {
        while (events.length) yield events.shift();
        await new Promise((resolve) => {
          wake = resolve;
        });
      }
    },
  };
  const input = (...next) => {
    events.push(...next);
    wake();
  };
  const shell = await openShell({
    server: server.url,
    cookie,
    renderer,
    display,
    async ask(request) {
      asked.push(request);
      return decision;
    },
    onFrame(next) {
      frame = next;
    },
  });
  let ended = false;
  void shell.closed.then((error) => {
    ended = error ?? true;
  });
  const until = async (find, what) => {
    for (let n = 0; n < 600; n++) {
      assert.equal(ended, false, String(ended));
      const found = frame && find(frame.scene);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const actions = frame?.scene.controls.map((c) => c.action);
    assert.fail(`${what} among ${actions}`);
  };
  const control = (action, world) =>
    until(
      ({ controls }) =>
        controls.find(
          (c) => c.action === action && (!world || c.world === world),
        ),
      action,
    );
  const click = ({ x, y, width, height }) => {
    const at = { x: x + width / 2, y: y + height / 2, button: 0 };
    input({ type: "move", ...at }, { type: "down", ...at });
    input({ type: "up", ...at });
  };
  const press = async (action, world) => click(await control(action, world));
  const shot = async (name) => {
    const pages = process.env.AOS_TEST_SHOTS;
    if (!pages) return;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await writeFile(join(pages, `${name}.png`), png(picture));
  };

  input({ type: "resize", width: 960, height: 680 });
  await press("new");
  await press("create");
  const editor = await until(
    ({ controls }) => controls.find((c) => c.editor && !c.editor.disabled),
    "input line",
  );
  assert.ok(picture.pixels.byteLength === 960 * 680 * 4);

  // Letters are shortcuts until the input line has the keyboard. Typing
  // right after the press must not wait for anything.
  click(editor);
  const say = async (text) => {
    input({ type: "text", text }, { type: "key", key: "Enter" });
  };
  input({ type: "text", text: "tset" });
  for (let n = 0; n < 4; n++) input({ type: "key", key: "Backspace" });
  await say("chat-fixture: request role world-presenter");
  const address = await until(
    ({ subgrids }) => subgrids.length && true,
    "conversation",
  );
  assert.ok(address);

  // The request reaches the operator outside the Shell. Left open once, it
  // comes back when the shield is pressed.
  const wait = async (count) => {
    for (let n = 0; asked.length < count && n < 200; n++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(asked.length, count);
  };
  await wait(1);
  assert.match(
    describeRequest(asked[0]),
    /^\/server\/codex\/\S+ asks for access to \/server\/worlds$/m,
  );
  assert.match(describeRequest(asked[0]), /\(world\.show\)/);
  decision = "approve";
  const shield = await until(
    ({ controls }) => controls.find((c) => c.action === "status:access"),
    "shield",
  );
  click(shield);
  await wait(2);
  assert.equal(asked[1].id, asked[0].id);
  await until(
    ({ overlay }) => /Access approved/.test(JSON.stringify(overlay)),
    "approval",
  );
  click(editor);

  await say(
    `chat-fixture: send /local/worlds world.show ${JSON.stringify({
      title: "Deploy the parser",
      elements: [
        {
          id: "where",
          type: "choice",
          label: "Where to?",
          options: ["Staging", "Production"],
        },
      ],
    })}`,
  );
  const { world } = await control("pick:where:1");
  await shot("native-world");
  await new Promise((resolve) => setTimeout(resolve, 450));
  await press("pick:where:1", world);
  await until(
    ({ controls }) => !controls.some((c) => c.world === world),
    "a World the server closed after the answer",
  );

  // The wheel zooms over the open grid, beside the window.
  const distance = frame.scene.grid.pose[5];
  input({ type: "wheel", x: 60, y: 300, dx: 0, dy: -300 });
  await until(
    ({ grid }) => grid.pose[5] < distance,
    "a camera that moved closer",
  );
  await shot("native-chat");
  input({ type: "close" });
  assert.equal(await shell.closed, undefined);
});
