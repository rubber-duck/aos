import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium, expect } from "@playwright/test";
import { browserServer } from "./browser-server.mjs";
import { connect, host } from "./semantic-transport.mjs";

const digest = (text) => createHash("sha256").update(text).digest("hex");

// Forward actual WebSocket frames. Pause each reader at its first chunk credit.
// For the submitting client only, withhold the confirmed edit reply so the
// control connection can be cut while both binary downloads are still open.
async function browserClient(browser, url, endpoint, dropReply = false) {
  const page = await browser.newPage();
  let disconnect, resumeReader;
  let editDeliveries = 0;
  await page.routeWebSocket(endpoint, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((data) => {
      const frame = typeof data === "string" && JSON.parse(data);
      if (
        frame.auth === "delivery" &&
        frame.envelope.message.type === "edit.lines"
      )
        editDeliveries++;
      if (!resumeReader && frame.next) {
        resumeReader = () => server.send(data);
      } else server.send(data);
    });
    server.onMessage((data) => {
      const frame = typeof data === "string" && JSON.parse(data);
      if (
        dropReply &&
        !disconnect &&
        frame.auth === "delivery" &&
        frame.envelope.message.type === "edit.applied"
      ) {
        disconnect = () => Promise.all([server.close(), socket.close()]);
      } else socket.send(data);
    });
  });
  await page.goto(url);
  const id = await page.evaluate(async (endpoint) => {
    const { BrowserHost } = await import("/runtime/browser/host.mjs");
    const aos = await BrowserHost.create({
      wasmModule: "/work/browser/aos_browser.js",
      trustedPeers: true,
    });
    await aos.connect(endpoint, "/server");
    const deltas = [];
    const ui = aos.register(
      "/web/editor",
      {
        actorType: "editor-client",
        description: "Observes a shared file-edit job",
        messages: {
          "state-changed": {
            directions: ["incoming"],
            description: "Job state delta",
            schema: { type: "object" },
          },
        },
      },
      (envelope) => deltas.push(envelope),
      true,
    );
    const call = aos.channelCall(ui);
    await call("/server/_registry", "registry.list");
    window.editor = { aos, call, deltas };
    return ui.actor.id;
  }, endpoint);
  return {
    page,
    id,
    call: (to, type, payload = {}) =>
      page.evaluate(
        ({ to, type, payload }) => window.editor.call(to, type, payload),
        { to, type, payload },
      ),
    readOutput: () =>
      page.evaluate(async () => {
        const { readStream } = await import("/runtime/browser/streams.mjs");
        const { call } = window.editor;
        const output = await call("/server/filesystem", "open", {
          entry: "notes.txt",
        });
        return new TextDecoder().decode(await readStream(call, output.name));
      }),
    waitForReply: () => expect.poll(() => Boolean(disconnect)).toBe(true),
    editDeliveries: () => editDeliveries,
    disconnect: () => disconnect(),
    waitForReader: () => expect.poll(() => Boolean(resumeReader)).toBe(true),
    resumeReader: () => resumeReader(),
  };
}

async function grant(admin, name, address, actions, clients) {
  const {
    authorization: { resource },
  } = await admin.call("/js/_registry", "registry.describe", { address });
  const role = await admin.call("/js/_auth", "auth.roles.publish", {
    name,
    expectedRevision: 0,
    permissions: actions.map((action) => ({
      action,
      resourceType: resource.resourceType,
    })),
  });
  await admin.call("/js/_auth", "auth.roles.activate", {
    role: role.id,
    revision: 1,
  });
  for (const client of clients)
    await admin.call("/js/_auth", "auth.roles.assign", {
      expectedRevision: 1,
      role: role.id,
      subject: client.id,
      scope: { kind: "resource", id: resource.id, descendants: false },
    });
}

test("another browser takes over the same file-edit child after the submitter loses its reply", {
  timeout: 120000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "aos-reconnect-"));
  let native, admin, server, browser;
  t.after(async () => {
    try {
      await browser?.close();
      if (server) await new Promise((done) => server.close(done));
      admin?.close();
      await native?.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  const root = join(dir, "files");
  await mkdir(root);
  const file = join(root, "notes.txt");
  await writeFile(file, "original\n");
  native = await host([
    "js",
    "--root",
    root,
    "--writable",
    "--state",
    join(dir, "state"),
    "--mode",
    "serve-fixture",
  ]);
  admin = await connect(native.endpoint);
  const manifest = JSON.parse(
    await readFile("scripts/js/fixtures/file-edit/package.json", "utf8"),
  );
  const modules = {};
  for (const path of Object.values(manifest.exports))
    modules[path] = await readFile(
      join("scripts/js/fixtures/file-edit", path),
      "utf8",
    );
  await admin.call("/js/_packages", "packages.publish", {
    package: { manifest, modules },
  });
  await admin.call("/js/_packages", "packages.spawn", {
    name: manifest.name,
    version: manifest.version,
    address: "/js/editor",
    options: { entry: "notes.txt", filesystem: "/js/filesystem" },
  });
  server = await browserServer();
  browser = await chromium.launch();
  const url = `http://127.0.0.1:${server.address().port}`;
  const first = await browserClient(browser, url, native.endpoint, true);
  const second = await browserClient(browser, url, native.endpoint);
  assert.notEqual(first.id, second.id);
  const clients = [first, second];
  for (const { id } of clients) {
    const { bindings } = await admin.call("/js/_auth", "auth.catalog", {
      subject: id,
    });
    assert.ok(bindings.length);
    for (const { id: binding } of bindings)
      await admin.call("/js/_auth", "auth.roles.revoke", { binding });
  }

  await grant(
    admin,
    "edit-registry",
    "/js/_registry",
    ["registry.list", "registry.describe"],
    clients,
  );
  await grant(admin, "edit-launch", "/js/editor", ["edit.open"], [first]);
  // Both clients may read the file; only the server job can write to the filesystem.
  await grant(admin, "edit-output", "/js/filesystem", ["open"], clients);
  await grant(admin, "edit-download", "/js/_streams", ["resolve"], clients);
  const opened = await first.call("/server/editor", "edit.open", {
    name: "review",
  });
  const job = `/server/editor/${opened.name}`;
  const nativeJob = `/js/editor/${opened.name}`;
  await grant(
    admin,
    "edit-observe",
    nativeJob,
    ["discover", "describe", "get-state"],
    clients,
  );
  await grant(admin, "edit-collaborator", nativeJob, ["edit.lines"], clients);
  await grant(admin, "edit-changes", nativeJob, ["_observe.state"], clients);

  const instance = (
    await first.call("/server/_registry", "registry.describe", { address: job })
  ).actor.id;
  const { state: initial } = await first.call(job, "get-state");
  assert.equal(initial.sha256, digest("original\n"));
  const edit = {
    startLine: 1,
    deleteCount: 1,
    replacement: "first edit\n",
    expectedSha256: initial.sha256,
  };
  const before = (await admin.call("/js/filesystem", "get-state")).state;
  const interrupted = assert.rejects(
    first.readOutput(),
    /stream consumer disconnected/i,
  );
  const continuing = second.readOutput();
  await Promise.all(clients.map((client) => client.waitForReader()));
  const lost = assert.rejects(
    first.call(job, "edit.lines", edit),
    /disconnected.*outcome unknown/i,
  );
  await first.waitForReply();
  assert.equal(first.editDeliveries(), 1);
  assert.equal(await readFile(file, "utf8"), "first edit\n");
  await first.disconnect();
  await Promise.all([lost, interrupted]);
  const after = (await admin.call("/js/filesystem", "get-state")).state;
  assert.equal(after.sourcesFailed, before.sourcesFailed + 1);
  second.resumeReader();
  assert.equal(await continuing, "original\n");

  // The collaborator already has edit permission. It discovers the existing
  // child from its own registry view, without a handoff or a new grant.
  const listed = await second.call("/server/_registry", "registry.list");
  assert.equal(listed.actors.length, 1);
  const [found] = listed.actors;
  assert.equal(found.id, instance);
  const { description } = await second.call(
    "/server/_registry",
    "registry.describe",
    { address: found.address },
  );
  assert.equal(description.actorType, "file-edit-job");
  const { state: saved } = await second.call(found.address, "get-state");
  assert.deepEqual(saved, {
    entry: "notes.txt",
    edits: 1,
    sha256: digest("first edit\n"),
  });
  assert.equal(await second.readOutput(), "first edit\n");
  await assert.rejects(
    second.call("/server/editor", "edit.open", { name: "another-job" }),
    /PermissionDenied/,
  );
  await assert.rejects(
    second.call(found.address, "edit.lines", edit),
    /stale-content/,
  );

  await second.call({ address: found.address, id: instance }, "_observe.state");
  assert.deepEqual(
    (await second.call(found.address, "get-state")).state,
    saved,
  );
  const final = await second.call(found.address, "edit.lines", {
    ...edit,
    expectedSha256: saved.sha256,
    replacement: "second edit\n",
  });
  assert.deepEqual(final, {
    ...saved,
    edits: 2,
    sha256: digest("second edit\n"),
  });
  await second.page.waitForFunction(
    (id) =>
      window.editor.deltas.some(
        (e) =>
          e.from.id === id && e.message.payload.record.payload.set.edits === 2,
      ),
    instance,
    { timeout: 5000 },
  );

  // Only now reconnect the original client. It subscribes and takes a fresh
  // snapshot; no edit request is replayed.
  await first.page.evaluate(
    (endpoint) => window.editor.aos.connect(endpoint, "/server"),
    native.endpoint,
  );
  await first.call({ address: job, id: instance }, "_observe.state");
  assert.deepEqual((await first.call(job, "get-state")).state, final);
  assert.equal(await second.readOutput(), "second edit\n");
  assert.equal(await readFile(file, "utf8"), "second edit\n");
  assert.equal(first.editDeliveries(), 1, "reconnect replayed an edit");
});
