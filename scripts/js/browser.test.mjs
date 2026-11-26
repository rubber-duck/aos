import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { chromium } from "@playwright/test";

const exec = promisify(execFile);
test("browser worker executes the shared SDK, restores durable state and compiles TS", {
  timeout: 120000,
}, async () => {
  const state = await mkdtemp(join(tmpdir(), "aos-browser-"));
  await exec("target/debug/aos-native", [
    "js",
    "--state",
    state,
    "--root",
    process.cwd(),
    "--mode",
    "browser",
  ]);
  const build = JSON.parse(
    await readFile(join(state, "browser-build.json"), "utf8"),
  );
  const bridge = await readFile("runtime/js/actor.js", "utf8");
  const compiler = await readFile(
    "node_modules/typescript/lib/typescript.js",
    "utf8",
  );
  const compilerBridge = await readFile("runtime/js/compiler.js", "utf8");
  const libs = {};
  for (const name of await readdir("node_modules/typescript/lib"))
    if (name.startsWith("lib.") && name.endsWith(".d.ts"))
      libs[`/lib/${name}`] = await readFile(
        `node_modules/typescript/lib/${name}`,
        "utf8",
      );
  const server = createServer(async (request, response) => {
    if (request.url === "/actor.mjs") {
      response.setHeader("Content-Type", "text/javascript");
      response.end(await readFile("runtime/browser/actor.mjs"));
    } else {
      response.setHeader("Content-Type", "text/html");
      response.end("<!doctype html><body>Browser actor validation</body>");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const result = await page.evaluate(
      async ({ build, bridge, compiler, compilerBridge, libs }) => {
        const { startActor, createIsolatedWorker } = await import("/actor.mjs");
        const db = await new Promise((yes, no) => {
          const open = indexedDB.open("aos-state", 1);
          open.onupgradeneeded = () => open.result.createObjectStore("records");
          open.onsuccess = () => yes(open.result);
          open.onerror = () => no(open.error);
        });
        const read = () =>
          new Promise((yes, no) => {
            const tx = db.transaction("records");
            const r = tx.objectStore("records").get("counter");
            r.onsuccess = () => yes(r.result ?? { version: 0, value: null });
            r.onerror = () => no(r.error);
          });
        const save = (value) =>
          new Promise((yes, no) => {
            const tx = db.transaction("records", "readwrite");
            tx.objectStore("records").put(value, "counter");
            tx.oncomplete = () => yes();
            tx.onerror = () => no(tx.error);
          });
        const replies = [];
        const events = [];
        const views = [];
        let replyReady;
        const dispatch = async ({ op, args, cause }) => {
          if (op === "begin-message") {
            if (!["request-0", "request-1"].includes(cause))
              throw new Error(
                "PermissionDenied: unknown browser fixture request",
              );
            return null;
          }
          if (
            op === "retain-cause" ||
            op === "release-cause" ||
            op === "complete-message"
          )
            return null;
          if (op === "restore") return read();
          if (op === "checkpoint") {
            const old = await read();
            if (old.version !== args.expectedVersion)
              throw new Error("version conflict");
            const record = { version: old.version + 1, value: args.value };
            await save(record);
            views.push(args.view);
            return record;
          }
          if (op === "view") {
            views.push(args.state);
            return null;
          }
          if (op === "event") {
            events.push(args.phase);
            return null;
          }
          if (op === "reply") {
            replies.push(args.payload);
            replyReady();
            return null;
          }
          throw new Error(`Unexpected ${op}`);
        };
        for (let i = 0; i < 2; i++) {
          const actor = await startActor({
            bridge,
            build,
            address: "/browser/counter",
            dispatch,
          });
          const replied = new Promise((resolve) => {
            replyReady = resolve;
          });
          actor.send({
            id: `request-${i}`,
            from: { id: "driver", address: "/browser/driver" },
            message: { type: "increment", payload: {} },
            correlation: `request-${i}`,
            causation: null,
          });
          await replied;
          await actor.close();
        }
        const brokenBuild = structuredClone(build);
        const entry = brokenBuild.entry.replace(/\.ts$/, ".js");
        brokenBuild.files[entry] +=
          '\nexports.default.stop = async () => { throw new Error("stop fixture failed"); };';
        const broken = await startActor({
          bridge,
          build: brokenBuild,
          address: "/browser/counter",
          dispatch,
        });
        let shutdownError;
        try {
          await broken.close();
        } catch (error) {
          shutdownError = String(error);
        }
        const remainingWorkers = document.querySelectorAll("iframe").length;
        const compileWorker = await createIsolatedWorker(
          `${compiler}\n${compilerBridge}\nonmessage=e=>postMessage(aosCompile(e.data));`,
        );
        const compiled = new Promise((resolve) =>
          compileWorker.onMessage(resolve),
        );
        compileWorker.send({
          files: { ...libs, "/main.ts": "export const n: number = 7;" },
          roots: ["/main.ts"],
          imports: { "/main.ts": {} },
        });
        const compiledResult = await compiled;
        compileWorker.close();
        const isolation = await createIsolatedWorker(
          `Promise.all([fetch('https://example.com').then(()=>false,()=>true),new Promise(resolve=>{try {const r=indexedDB.open('aos-state');r.onerror=()=>resolve(true);r.onsuccess=()=>resolve(false);}catch{resolve(true);}})]).then(result=>postMessage({result,node:typeof process}));`,
        );
        const blocked = await new Promise((resolve) =>
          isolation.onMessage(resolve),
        );
        isolation.close();
        db.close();
        return {
          replies,
          events,
          views,
          compiled: compiledResult,
          blocked,
          shutdownError,
          remainingWorkers,
        };
      },
      { build, bridge, compiler, compilerBridge, libs },
    );
    assert.deepEqual(result.replies, [{ count: 1 }, { count: 2 }]);
    assert.deepEqual(result.events, [
      "counter.incremented",
      "counter.incremented",
    ]);
    assert.equal(result.views.at(-1).count, 2);
    assert.match(result.shutdownError, /stop fixture failed/);
    assert.equal(result.remainingWorkers, 0);
    assert.deepEqual(result.compiled.diagnostics, []);
    assert.match(result.compiled.output["/main.js"], /exports.n = 7/);
    assert.deepEqual(result.blocked, {
      result: [true, true],
      node: "undefined",
    });
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
