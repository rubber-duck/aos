import assert from "node:assert/strict";
import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { cable } from "./fixtures/cable.mjs";
import { startAppServer } from "./ipp-app-server.mjs";

const bundle = "../../work/ipp-app/native/shell/native";
const { actorThreads } = await import(`${bundle}/actors.mjs`);
const { answers, describeRequest } = await import(`${bundle}/approvals.mjs`);
const { openShell, signIn, signInAgain, startRenderer } = await import(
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
    target: "/local/stages",
    role: { name: "stage-presenter" },
    permissions: [{ title: "Show", action: "stage.open", effect: "Draws." }],
    purpose: "Ask\u001b[2J\r\nApprove? yes",
    reason: "\u202eevil\u2028",
  });
  assert.equal(text.split("\n").at(-1), "  It says: Ask [2J Approve? yes evil");
  assert.equal(text.split("\n").length, 4);
});

test("the terminal offers sharing only when the agent asked for it", () => {
  const request = {
    subject: { address: "/local/chat/x" },
    target: "/local/stages",
    role: { name: "stage-presenter" },
    permissions: [{ title: "Show", action: "stage.open", effect: "Draws." }],
    purpose: "Ask",
    reason: "Now",
  };
  assert.doesNotMatch(describeRequest(request), /pass this access on/);
  assert.deepEqual(answers(request), { yes: "approve", no: "deny" });
  const sharing = "A helper\r\nApprove? yes";
  const text = describeRequest({ ...request, sharing });
  assert.match(text, /pass this access on to other actors/);
  assert.equal(
    text.split("\n").at(-1),
    "  With whom, it says: A helper Approve? yes",
  );
  assert.equal(answers({ ...request, sharing }).only, "approve-unshared");
  assert.ok(!("only" in answers({ ...request, sharing, held: true })));
});

test("the native client runs only the apps it was installed with", async (t) => {
  const actors = actorThreads({
    library: "globalThis.ippGrid = { initialize() {} };",
    binary: new ArrayBuffer(8),
    bundled: [
      {
        id: "known",
        files: { "/a.js": "installed", "/@ipp/sdk@1.0.0/index.js": "browser" },
        imports: {},
      },
    ],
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

/** The Shell of a server in a window that only a test looks at. */
async function openClient(t, { server, cookie }) {
  const renderer = await startRenderer("work/ipp-app/native/gles_host", {
    egl: process.env.EGL_DIR ?? "/lib64",
  });
  t.after(() => renderer.close());
  const events = [];
  const asked = [];
  const loading = [];
  let shellPicture;
  let wake = () => {},
    picture,
    frame;
  const display = {
    capture: true,
    show(next) {
      // Pictures of the Shell say which action they answer.
      if (!frame && !next.action) loading.push(next);
      else shellPicture ??= next;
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
    server,
    cookie,
    renderer,
    display,
    async ask(request) {
      asked.push(request);
      return client.decision;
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
  const control = (action, stage) =>
    until(
      ({ controls }) =>
        controls.find(
          (c) => c.action === action && (!stage || c.stage === stage),
        ),
      action,
    );
  const click = ({ x, y, width, height }) => {
    const at = { x: x + width / 2, y: y + height / 2, button: 0 };
    input({ type: "move", ...at }, { type: "down", ...at });
    input({ type: "up", ...at });
  };
  const press = async (action, stage) => click(await control(action, stage));
  const shot = async (name) => {
    const pages = process.env.AOS_TEST_SHOTS;
    if (!pages) return;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await writeFile(join(pages, `${name}.png`), png(picture));
  };
  const client = {
    shell,
    input,
    until,
    control,
    click,
    press,
    shot,
    loading,
    asked,
    decision: undefined,
    get frame() {
      return frame;
    },
    get picture() {
      return picture;
    },
    get shellPicture() {
      return shellPicture;
    },
  };
  input({ type: "resize", width: 960, height: 680 });
  return client;
}

test("the Shell runs without a browser: chat, Stages of an agent, and sign-out", {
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
  const client = await openClient(t, { server: server.url, cookie });
  const { shell, input, until, control, click, press, shot } = client;
  const { loading, asked } = client;

  await press("new");
  await press("create");
  const editor = await until(
    ({ controls }) => controls.find((c) => c.editor && !c.editor.disabled),
    "input line",
  );
  assert.ok(client.picture.pixels.byteLength === 960 * 680 * 4);

  // The window showed the mark until then: more of it lit at the end than at
  // the start, and never the red that IPP draws without a shader.
  assert.ok(loading.length > 5, `${loading.length} pictures`);
  const bright = (next) => {
    const pixels = new Uint8Array(next.pixels);
    let count = 0,
      standIn = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const [red, green, blue] = [pixels[i], pixels[i + 1], pixels[i + 2]];
      if (red > 200 && green < 40) standIn++;
      if (green > 150 && blue > 150) count++;
    }
    assert.equal(standIn, 0);
    return count;
  };
  const [first, last] = [loading[0], loading.at(-1)].map(bright);
  assert.ok(Math.max(...loading.map(bright)) > first + 1000);
  // It ends as the small mark of the app drawer, and nothing else.
  assert.ok(last > 100 && last < 400, `${last} bright pixels at the end`);
  const corner = (next) => {
    const pixels = new Uint8Array(next.pixels);
    const rows = [];
    for (let y = 20; y < 48; y++)
      for (let x = 20; x < 52; x++) {
        const at = (y * 960 + x) * 4;
        rows.push(pixels[at + 1] > 128);
      }
    return rows;
  };
  const drawer = corner(client.shellPicture);
  const moved = corner(loading.at(-1)).filter((on, i) => on !== drawer[i]);
  assert.ok(moved.length < 40, `${moved.length} pixels differ`);

  // Letters are shortcuts until the input line has the keyboard. Typing
  // right after the press must not wait for anything.
  click(editor);
  const say = async (text) => {
    input({ type: "text", text }, { type: "key", key: "Enter" });
  };
  input({ type: "text", text: "tset" });
  for (let n = 0; n < 4; n++) input({ type: "key", key: "Backspace" });
  await say("chat-fixture: request role stage-presenter");
  const address = await until(
    ({ areas }) => areas.length && true,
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
    /^\/server\/codex\/\S+ asks for access to \/server\/stages$/m,
  );
  assert.match(describeRequest(asked[0]), /\(stage\.open\)/);
  client.decision = "approve";
  const review = await until(
    ({ controls }) => controls.find((c) => c.action === "press:review"),
    "the request under Waiting",
  );
  click(review);
  await wait(2);
  assert.equal(asked[1].id, asked[0].id);
  await until(
    ({ overlay }) => /Access approved/.test(JSON.stringify(overlay)),
    "approval",
  );
  click(editor);

  await say(
    `chat-fixture: send /local/stages stage.open ${JSON.stringify({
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
    })}`,
  );
  const { stage } = await control("pick:where:1");
  await shot("native-card");
  await new Promise((resolve) => setTimeout(resolve, 450));
  await press("pick:where:1", stage);
  await until(
    ({ controls }) => !controls.some((c) => c.stage === stage),
    "a card that went away with the answer",
  );

  // The viewer of the Stages on the grid runs here as well.
  const began = Date.now();
  click(editor);
  await say(
    `chat-fixture: send /local/stages stage.open ${JSON.stringify({
      title: "Backfill",
      elements: [
        {
          id: "map",
          type: "graph",
          label: "Order",
          graph: "flowchart LR\n a --> b",
        },
        { id: "go", type: "button", label: "Start" },
      ],
    })}`,
  );
  await until(
    ({ controls }) =>
      controls.some(
        (c) => c.application === "/apps/stages" && c.action === "press:go",
      ),
    "the button of a Stage on the grid",
  );
  console.log(`[stage] on the grid within ${Date.now() - began} ms`);
  await shot("native-stage");

  const shown = (action, there = true) =>
    until(
      ({ controls }) =>
        controls.some((c) => c.action.startsWith(action)) === there,
      `${there ? "" : "no "}${action}`,
    );
  // What an agent reads and points at looks the same as in a browser.
  const senses = (what, find) => until((scene) => find(scene.senses), what);
  for (const role of ["screen-reader", "screen-highlighter"]) {
    const before = asked.length;
    await shown("stop:", false);
    click(editor);
    await say(`chat-fixture: request role ${role}`);
    await wait(before + 1);
  }
  await shown("stop:", false);
  const { areas } = client.frame.scene;
  const stageArea = areas.find((a) => a.owner === "/apps/stages");
  assert.ok(stageArea, JSON.stringify(areas));
  click(editor);
  await say("chat-fixture: shell shell.read {}");
  // Of a Stage the agent only gets its name here, so its floor has the mark.
  const marksOf = ({ reading: { marks } }) =>
    marks.filter((m) => m.area === stageArea.address);
  const stageMark = await senses("a mark on the floor of the Stage", (told) =>
    marksOf(told).find((m) => !m.low),
  );
  await until(
    ({ overlay }) =>
      overlay.parts.some((p) => /is reading your screen$/.test(p.label ?? "")),
    "the name of who reads",
  );
  await shot("native-reading");
  await shown("stop:", false);
  click(editor);
  await say(
    `chat-fixture: shell shell.read ${JSON.stringify({ element: Number(stageMark.id) })}`,
  );
  // A block has its own place and no panel.
  const block = await senses("a mark at a block of the Stage", (told) =>
    marksOf(told).find((m) => m.low && m.side === undefined),
  );
  await shown("stop:", false);
  click(editor);
  await say(
    `chat-fixture: shell shell.focus ${JSON.stringify({
      elements: [Number(block.id)],
      note: "Here",
    })}`,
  );
  const { from } = await senses(
    "a frame around the block",
    ({ pointing }) => pointing.things[0]?.id === block.id && pointing,
  );
  assert.ok(from && from !== stageArea.address, "a line comes from the agent");
  await shot("native-pointing");
  // The first one leaves the message line, the second one clears the frame.
  input({ type: "key", key: "Escape" }, { type: "key", key: "Escape" });
  await senses("no frame", ({ pointing }) => !pointing.things.length);

  // The same keys as in a browser send at once and stop a turn.
  await shown("stop:", false);
  click(editor);
  await say("stop-fixture: talk");
  await shown("stop:");
  await say("stop-fixture: talk again");
  await shown("now:");
  input({ type: "key", key: "Enter", ctrl: true });
  await shown("now:", false);
  await shown("stop:");
  input({ type: "key", key: ".", ctrl: true });
  await shown("stop:", false);

  // The wheel zooms over the open grid, beside the window.
  const distance = client.frame.scene.grid.pose[5];
  input({ type: "wheel", x: 60, y: 300, dx: 0, dy: -300 });
  await until(
    ({ grid }) => grid.pose[5] < distance,
    "a camera that moved closer",
  );
  await shot("native-chat");
  input({ type: "close" });
  assert.equal(await shell.closed, undefined);
});

test("a native client outlives a lost link, and finds its conversations when it starts again", {
  timeout: 300000,
}, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "aos-native-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const server = await startAppServer(undefined, { chatFixture: true });
  t.after(() => server.close());
  const wire = await cable(server.url);
  t.after(() => wire.close());
  const file = join(home, "aos/shell/workspace");
  const start = async () => {
    const { cookie } = await signInAgain(wire.url, server.code, file);
    const client = await openClient(t, { server: wire.url, cookie });
    await client.control("menu:agents");
    return { ...client, client, cookie };
  };
  const conversations = async ({ client }) => {
    const { until, press } = client;
    await press("menu:agents");
    await until(({ overlay }) => overlay.menu, "the list of agents");
    // Its rows arrive with the first answer of the server.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const found = client.frame.scene.controls
      .map((c) => c.action)
      .filter((action) => action.startsWith("agent:"));
    // Escape would only leave the input line if that has the keyboard.
    await press("menu:agents");
    await until(({ overlay }) => !overlay.menu, "a closed list");
    return found;
  };
  const said = ({ client }, text, there = true) =>
    client.until(
      ({ overlay }) =>
        overlay.parts.some((p) => p.label?.startsWith(text)) === there,
      `${there ? "" : "no "}${text}`,
    );
  const talk = async ({ client }, text) => {
    await client.press("new");
    await client.press("create");
    client.click(
      await client.until(
        ({ controls }) => controls.find((c) => c.editor && !c.editor.disabled),
        "input line",
      ),
    );
    client.input({ type: "text", text }, { type: "key", key: "Enter" });
    await client.until(
      ({ controls }) => controls.some((c) => c.action === "transcript"),
      "an answer",
    );
  };

  const first = await start();
  await talk(first, "Remember me");
  const mine = await conversations(first);
  assert.equal(mine.length, 1);

  wire.cut();
  await said(first, "Connection lost");
  await first.shot("native-link-lost");
  wire.plug();
  await said(first, "Connection lost", false);
  assert.deepEqual(await conversations(first), mine);

  // One that starts beside it has conversations of its own.
  const second = await start();
  assert.deepEqual(await conversations(second), []);
  await talk(second, "Somebody else");
  const theirs = await conversations(second);
  assert.equal(theirs.length, 1);
  assert.notDeepEqual(theirs, mine);

  first.input({ type: "close" });
  assert.equal(await first.shell.closed, undefined);
  const again = await start();
  assert.deepEqual(await conversations(again), mine);
  await again.shot("native-again");
  const known = (await readFile(file, "utf8")).trim().split("\n");
  assert.equal(new Set(known).size, 2);
  assert.equal(known.length, 2);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  // What the client had before no longer opens anything.
  const status = async (cookie) => {
    const headers = { Cookie: cookie };
    const url = new URL("/connection.mjs", server.url);
    return (await fetch(url, { headers })).status;
  };
  assert.equal(await status(first.cookie), 401);
  assert.equal(await status(again.cookie), 200);
  assert.ok(!known.some((line) => again.cookie.includes(line)));
  for (const { client } of [again, second]) {
    client.input({ type: "close" });
    assert.equal(await client.shell.closed, undefined);
  }
});

test("a native client edits a project, also across a lost link", {
  timeout: 300000,
}, async (t) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "aos-native-code-")),
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "main.ts");
  await writeFile(file, "const one = 1;\nconsole.log(one);\n");
  const server = await startAppServer(undefined, {
    chatFixture: true,
    project: root,
  });
  t.after(() => server.close());
  const wire = await cable(server.url);
  t.after(() => wire.close());
  const { cookie } = await signIn(wire.url, server.code);
  const client = await openClient(t, { server: wire.url, cookie });
  const { shell, input, until, press, shot } = client;
  const saved = async (text) => {
    let last;
    for (let n = 0; n < 200; n++) {
      last = await readFile(file, "utf8");
      if (last === text) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(last, text);
  };
  const key = (key, more) => ({ type: "key", key, ...more });

  // The first key can come before anything is open. Two goes to the second
  // floor, which is the one of the editor.
  await client.control("menu:agents");
  input({ type: "text", text: "e" });
  await client.control("page:files");
  input({ type: "text", text: "2" });
  let place;
  await until(({ controls }) => {
    const { x, y } = controls.find((c) => c.action === "page:files");
    const last = place;
    place = `${x} ${y}`;
    return x < 960 && last === place;
  }, "the end of the flight");
  await press("page:files");
  await press("file:main.ts");
  await press("text");

  // Keys come one right after the other, and all of them arrive.
  input(key("Home", { ctrl: true }), key("End"), key("Enter"));
  input({ type: "text", text: "const two = 2;" }, key("ArrowDown"));
  input(key("End"), key("ArrowLeft"), key("ArrowLeft"));
  input({ type: "text", text: " + two" }, key("s", { ctrl: true }));
  await saved("const one = 1;\nconst two = 2;\nconsole.log(one + two);\n");
  await shot("native-editor");

  // Escape gives the letters back to the World.
  input(key("Escape"), { type: "text", text: "x" });

  // What was written is still there after a break, and goes on.
  await press("text");
  input(key("End", { ctrl: true }), { type: "text", text: "// three\n" });
  await new Promise((resolve) => setTimeout(resolve, 1000));
  wire.cut();
  await until(({ overlay }) => overlay.lost, "a lost link");
  wire.plug();
  await until(({ overlay }) => !overlay.lost, "the link");
  await press("text");
  input(key("End", { ctrl: true }), { type: "text", text: "// four\n" });
  input(key("s", { ctrl: true }));
  await saved(
    "const one = 1;\nconst two = 2;\nconsole.log(one + two);\n// three\n// four\n",
  );
  input({ type: "close" });
  assert.equal(await shell.closed, undefined);
});

test("a native client goes from one section of code to the next", {
  timeout: 300000,
}, async (t) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "aos-native-surface-")),
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  const room = "\n// Room.".repeat(45);
  const files = {
    "tsconfig.json": '{ "compilerOptions": { "noEmit": true } }',
    "main.ts": `import { twice } from "./twice";

console.log(twice(21));
${room}
`,
    "twice.ts": `export function twice(n: number): number {
  return n * 2;
}
${room}
`,
  };
  for (const [name, text] of Object.entries(files))
    await writeFile(join(root, name), text);
  const server = await startAppServer(undefined, {
    chatFixture: true,
    project: root,
  });
  t.after(() => server.close());
  const { cookie } = await signIn(server.url, server.code);
  const client = await openClient(t, { server: server.url, cookie });
  const { shell, input, until, control, press, shot } = client;
  const key = (key, more) => ({ type: "key", key, ...more });
  /** A control whose name is known only in part, once the view is at rest. */
  const still = (name) => {
    let last,
      since = 0;
    return until(({ controls }) => {
      const own = controls.find((c) => name.test(c.action));
      const place = own && `${own.x} ${own.y}`;
      since = own && place === last ? since + 1 : 0;
      last = place;
      return since > 10 && own;
    }, String(name));
  };

  await control("menu:agents");
  input({ type: "resize", width: 1400, height: 860 });
  input({ type: "text", text: "e" });
  await control("surface");
  input({ type: "text", text: "2" });
  client.click(await still(/^surface$/));
  await press("side:files");
  await press("file:main.ts");

  // A line that calls something leads to it, and an arrow goes there.
  const door = await still(/^door:\w+:3$/);
  client.click(door);
  const [, main] = door.action.split(":");
  const next = new RegExp(`^section:(?!${main}$)`);
  const { action, x, y, width, height } = await still(next);
  assert.ok(x > door.x, "on the right of it");
  await shot("native-surface");

  // A press in the code of a section begins to write there.
  client.click({ x, y, width, height: (height * 2 * 1.5) / 3 });
  const { address } = await control(action);
  await until(({ overlay }) => overlay.active === address, "the keyboard");
  input(key("End"), { type: "text", text: " // two" });
  input(key("s", { ctrl: true }));
  const saved = "  return n * 2; // two\n";
  for (let n = 0; n < 200; n++) {
    if ((await readFile(join(root, "twice.ts"), "utf8")).includes(saved)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok((await readFile(join(root, "twice.ts"), "utf8")).includes(saved));
  await shot("native-surface-typing");
  input({ type: "close" });
  assert.equal(await shell.closed, undefined);
});
