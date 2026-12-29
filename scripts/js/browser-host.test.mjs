import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "@playwright/test";
import { build as bundle } from "esbuild";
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
        dependencies: { "@aos": "^2.0.0" },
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
        const routes = [];
        const watch = await h.watchRouting((record) => {
          const { type, kind, from, to, asks, settles, outcome } = record;
          routes.push(
            JSON.parse(
              JSON.stringify({ type, kind, from, to, asks, settles, outcome }),
            ),
          );
        });
        const remote = await h.call(`${alias}/probe`, "echo", {
          text: "from browser",
        });
        const traffic = h.entries.get("/js/_traffic");
        await traffic.queue;
        await h.rpc(traffic, h.router.actor, "_unobserve", {
          watch: watch.watch,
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
          routes,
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
    const sent = { kind: "echo", from: "/js/controller", to: "/js-2/probe" };
    const [asked, answered, settled] = result.routes;
    assert.equal(result.routes.length, 3);
    assert.deepEqual(asked, { type: "route.enqueued", ...sent, asks: true });
    assert.deepEqual(answered, {
      type: "route.accepted",
      kind: "result",
      from: sent.to,
      to: sent.from,
      asks: false,
      settles: true,
    });
    assert.deepEqual(settled, {
      ...{ type: "route.settled", ...sent },
      ...{ asks: true, outcome: "answered" },
    });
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

test("registry watches span mounts and retire only the Rust session of a departed opener", {
  timeout: 120000,
}, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "aos-lifetime-"));
  const native = await host([
    "js",
    "--state",
    state,
    "--root",
    process.cwd(),
    "--mode",
    "serve-fixture",
    ...[
      "@python",
      "@typescript",
      "@ipp",
      "@aos/voice",
      "@aos/agy",
      "@aos/muse",
      "@aos/codex",
      "@aos/claude",
      "@aos/agent-runtime",
      "@aos/agent-tools",
      "@aos/counter",
    ].flatMap((n) => ["--exclude-package", n]),
  ]);
  let page, browser, server;
  t.after(async () => {
    await page?.evaluate(() => window.aos?.close());
    await browser?.close();
    await new Promise((resolve) =>
      server ? server.close(resolve) : resolve(),
    );
    await native.close();
    await rm(state, { recursive: true, force: true });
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
        localRoots: ["/world"],
        bridge,
        trustedActors: true,
        trustedPeers: true,
        storage: crypto.randomUUID(),
      });
      window.aos = h;
      const alias = await h.connect(endpoint, "/js");
      const factory = alias + "/rust";
      const registry = alias + "/_registry";
      await h.call(alias + "/_packages", "packages.spawn", {
        name: "@rust",
        version: "^1.0.0",
        address: factory,
        options: {
          processService: "/js/os/process",
          filesystem: "/js/filesystem",
        },
      });
      const notices = [];
      const closed = Promise.withResolvers();
      const make = (name, receive) =>
        h.register(
          "/js/" + name,
          {
            actorType: "observer",
            description: "lifetime test",
            messages: {
              "registry.lifetime.changed": {
                directions: ["incoming"],
                schema: { type: "object" },
              },
            },
          },
          receive,
        );
      // Reserved browser roots can name a local actor directly. Its
      // registration is observable locally, even once it has been removed.
      const root = h.register("/world", {
        actorType: "world",
        description: "local root",
        messages: {},
      });
      const inspect = () =>
        h.call("/js/_registry", "registry.lifetime.get", {
          target: root.actor,
        });
      const registered = await inspect();
      await h.stop(root);
      const removed = await inspect();
      const first = make("first"),
        second = make("second", async (notice) => {
          notices.push(notice);
          if (notice.message.payload.status === "retired")
            closed.resolve(notice);
        });
      const open = (who, name) =>
        h.rpc(who, factory, "project.open", { name, mode: "raw" });
      const a = await open(first, "one");
      const list = async () => (await h.call(registry, "registry.list")).actors;
      const before = await list();
      const resources = before.filter(
        (item) =>
          item.address.startsWith(a.address) ||
          item.address.includes("/os/process/p"),
      );
      const target = before.find((item) => item.address === a.address);
      const b = await open(second, "two");
      const watch = await h.rpc(
        second,
        registry,
        "registry.lifetime.subscribe",
        { target, health: true },
      );
      // Independent, registration-only observer. Cleanup can finish in any
      // order, so wait for the process and each feed as well as the project.
      const allClosed = Promise.withResolvers();
      const pending = new Map();
      const cleanup = make("cleanup", async (event) => {
        const update = event.message.payload;
        if (
          event.from.address !== registry ||
          update.status !== "retired" ||
          update.lastReportedHealth !== undefined ||
          pending.get(update.target.id) !== update.subscription
        )
          return allClosed.reject(Error("Unexpected registry update"));
        pending.delete(update.target.id);
        if (!pending.size) allClosed.resolve();
      });
      for (const resource of resources) {
        const snapshot = await h.rpc(
          cleanup,
          registry,
          "registry.lifetime.subscribe",
          { target: resource },
        );
        pending.set(resource.id, snapshot.subscription);
      }
      await h.call(target, "health");
      const health = await h.call(registry, "registry.lifetime.get", {
        target,
        health: true,
      });
      // A forged callback from an application actor must not end a session.
      await h
        .route(
          h.envelope(second, registry, "registry.lifetime.changed", {
            subscription: watch.subscription,
            revision: 1,
            status: "retired",
            target: first.actor,
          }),
        )
        .catch(() => {});
      await h.call(target, "get-state");
      await h.stop(first);
      const replacement = make("first");
      await Promise.race([
        Promise.all([closed.promise, allClosed.promise]),
        new Promise((_, reject) =>
          setTimeout(
            () =>
              reject(
                Error(
                  "No retirement " +
                    JSON.stringify({
                      notices,
                      pending: [...pending],
                      errors: h.errors,
                    }),
                ),
              ),
            10000,
          ),
        ),
      ]);
      const old = await h.call(registry, "registry.lifetime.get", { target });
      const live = await list();
      const next = await open(replacement, "one");
      const current = (await list()).find(
        (item) => item.address === next.address,
      );
      const attempt = async (actor) => {
        try {
          await h.route(h.envelope(second, actor, "health", {}));
          return "accepted";
        } catch (error) {
          return String(error);
        }
      };
      const stale = await attempt(target);
      const gone = await h.call(registry, "registry.lifetime.subscribe", {
        target,
      });
      const other = await h.call(b.address, "get-state");
      await h.rpc(second, b.address, "project.close");
      await h.rpc(replacement, next.address, "project.close");
      return {
        alias,
        registered,
        removed,
        watch,
        target,
        health,
        notices,
        old,
        current,
        stale,
        gone,
        other,
        resources,
        remaining: resources.filter((a) => live.some((b) => a.id === b.id)),
      };
    },
    {
      endpoint: native.endpoint,
      bridge: await readFile("runtime/js/actor.js", "utf8"),
    },
  );
  assert.equal(result.alias, "/js-2");
  assert.equal(result.registered.status, "registered");
  assert.equal(result.removed.status, "retired");
  assert.equal(result.watch.status, "registered");
  assert.equal(result.watch.lastReportedHealth, null);
  assert.equal(result.health.lastReportedHealth, "ok");
  assert.equal(result.notices[0].message.payload.lastReportedHealth, "ok");
  assert.deepEqual(
    result.notices.map((n) => n.message.payload.revision),
    [1, 2],
  );
  assert.equal(result.old.status, "retired");
  assert.equal(result.gone.status, "retired");
  assert.equal(result.gone.subscription, undefined);
  assert.equal(result.current.address, result.target.address);
  assert.notEqual(result.current.id, result.target.id);
  assert.match(result.stale, /ActorGone/);
  assert.ok(result.other.state);
  assert.ok(result.resources.some((r) => r.address.includes("/os/process/p")));
  assert.deepEqual(result.remaining, []);
  assert.deepEqual(
    result.notices.map((n) => n.message.payload.status),
    ["registered", "retired"],
  );
  for (const n of result.notices) {
    assert.equal(n.from.address, "/js-2/_registry");
    assert.equal(n.message.payload.subscription, result.watch.subscription);
    assert.deepEqual(n.message.payload.target, result.target);
  }
});

test("router filters IPP traffic before WASM while independent traces stay complete", async (t) => {
  const server = await browserServer();
  t.after(() => new Promise((r) => server.close(r)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const result = await page.evaluate(async () => {
    const { BrowserHost } = await import("/runtime/browser/host.mjs");
    const { watchTraffic } = await import("/apps/ipp/web/traffic.mjs");
    const h = await BrowserHost.create({
      wasmModule: "/work/browser/aos_browser.js",
      localRoots: ["/apps"],
      trustedActors: true,
    });
    const spec = {
      actorType: "fixture",
      description: "Traffic probe",
      messages: {
        echo: {
          directions: ["incoming"],
          description: "Echo",
          schema: { type: "object" },
        },
        result: {
          directions: ["outgoing"],
          description: "Result",
          schema: { type: "object" },
        },
      },
    };
    const traces = [];
    const observer = h.register("/web/inspector", spec, (e) =>
      traces.push(e.message.payload.record.type),
    );
    const sender = h.register("/apps/sender", spec, () => {});
    const receiver = h.register("/apps/receiver", spec, (e) => {
      if (e.message.payload.fail) throw Error("expected");
      return h.reply(receiver, e, "result", {});
    });
    const original = h.core;
    let ops = [];
    const notices = [];
    h.core = (request) => {
      ops.push(request.op);
      return original(request);
    };
    async function run(kind, payload = {}) {
      ops = [];
      await h.rpc(
        sender,
        receiver.actor,
        kind,
        payload,
        undefined,
        undefined,
        undefined,
        true,
      );
      await receiver.queue;
      await h.entries.get("/web/_traffic")?.queue;
      await observer.queue;
      return ops.slice();
    }
    const baseline = await run("get-state");
    const shown = [];
    const traffic = watchTraffic(h, "/server", {
      isAgent: () => false,
      placeOf: (path) => path,
      show: (signals) => shown.push(...signals),
    });
    await traffic.ready;
    const tap = h.entries.get("/web/_traffic");
    const display = tap.handler;
    tap.handler = (e) => {
      const { sequence, record } = e.message.payload;
      notices.push([sequence, record.type, record.kind]);
      return display(e);
    };
    const quiet = await run("get-state");
    const full = await h.rpc(observer, h.router.actor, "_observe.traces");
    await run("get-state");
    const all = traces.splice(0);
    await h.rpc(observer, h.router.actor, "_unobserve", { watch: full.watch });
    const released = await run("get-state");
    const selected = await h.rpc(observer, h.router.actor, "_observe.traces", {
      filter: {
        kinds: ["span.ended", "route.accepted"],
        operations: ["get-state", "state"],
        excludeOperations: ["state"],
      },
    });
    await run("get-state");
    const narrow = traces.splice(0);
    await h.rpc(observer, h.router.actor, "_unobserve", {
      watch: selected.watch,
    });
    const visible = await run("echo");
    await run("echo", { fail: true });
    // The World gets it 40 ms after the first message.
    await new Promise((resolve) => setTimeout(resolve, 60));
    await h.close();
    return {
      baseline,
      quiet,
      visible,
      all,
      released,
      narrow,
      notices,
      shown,
      errors: h.errors,
    };
  });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.quiet, result.baseline);
  assert.deepEqual(result.released, result.baseline);
  assert.ok(!result.visible.includes("select"));
  assert.equal(result.visible.filter((op) => op === "accept").length, 1);
  assert.equal(result.visible.filter((op) => op === "trace.send").length, 2);
  // The question and the notices of it, of its answer and of its end.
  for (const phase of ["begin", "complete"])
    assert.equal(result.visible.filter((op) => op === phase).length, 4);
  assert.deepEqual(
    result.all.sort(),
    ["route.attempt", "span.started", "route.accepted", "span.ended"]
      .flatMap((type) => [type, type])
      .concat("route.settled")
      .sort(),
  );
  assert.deepEqual(result.narrow.sort(), ["route.accepted", "span.ended"]);
  assert.deepEqual(
    result.notices,
    [
      ["route.accepted", "echo"],
      ["route.accepted", "result"],
      ["route.settled", "echo"],
      ["route.accepted", "echo"],
      ["route.accepted", "error"],
      ["route.settled", "echo"],
    ].map((notice, i) => [i + 1, ...notice]),
  );
  const [first, answer, second, failed, ...more] = result.shown;
  for (const { id, ...rest } of [first, second])
    assert.deepEqual(rest, {
      ...{ kind: "ask", by: "agent", count: 1 },
      ...{ from: "/apps/sender", to: "/apps/receiver" },
    });
  assert.notEqual(first.id, second.id);
  assert.deepEqual(answer, { id: first.id, kind: "answer" });
  assert.deepEqual(failed, { id: second.id, kind: "failed" });
  assert.deepEqual(more, []);
});

test("a question in the browser ends as unknown when its answer cannot come any more", async (t) => {
  const server = await browserServer();
  t.after(() => new Promise((r) => server.close(r)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const result = await page.evaluate(async () => {
    const { BrowserHost } = await import("/runtime/browser/host.mjs");
    const { watchTraffic } = await import("/apps/ipp/web/traffic.mjs");
    const h = await BrowserHost.create({
      wasmModule: "/work/browser/aos_browser.js",
      localRoots: ["/apps"],
      trustedActors: true,
    });
    const message = (direction) => ({
      directions: [direction],
      description: "Test",
      schema: { type: "object" },
    });
    const spec = {
      actorType: "fixture",
      description: "Does not answer",
      messages: { ask: message("incoming"), result: message("outgoing") },
    };
    const sender = h.register("/apps/sender", spec, () => {});
    let shown = [];
    const traffic = watchTraffic(h, "/server", {
      isAgent: () => false,
      placeOf: (path) => path,
      show: (signals) => shown.push(...signals),
    });
    await traffic.ready;
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    /** What is shown at first, and what more after `then` has happened. */
    async function ask(name, handler, deadline, then) {
      const receiver = h.register(`/apps/${name}`, spec, handler);
      const ended = h
        .rpc(sender, receiver.actor, "ask", {}, undefined, deadline)
        .then(
          () => "answered",
          (error) => String(error),
        );
      await wait(400);
      const before = shown.map(({ kind }) => kind);
      shown = [];
      then?.(receiver);
      await wait(1700);
      const after = shown.map(({ kind }) => kind);
      shown = [];
      return { before, after, ended };
    }
    const forever = () => new Promise(() => {});
    const cases = {
      // It is done with the message, and has not answered.
      silent: await ask("silent", () => {}, 4000),
      waiting: await ask("waiting", forever, 4000),
      late: await ask("late", forever, 700),
      stopped: await ask("stopped", forever, 4000, (entry) => h.remove(entry)),
      crashed: await ask("crashed", forever, 4000, (entry) =>
        h.crashed(entry, "broken"),
      ),
    };
    for (const one of Object.values(cases)) one.ended = await one.ended;
    await wait(400);
    // The one that waited in vain has reached its deadline by now.
    const rest = shown.map(({ kind }) => kind);
    const { errors } = h;
    await h.close();
    return { cases, rest, errors };
  });
  const { silent, waiting, late, stopped, crashed } = result.cases;
  for (const one of [waiting, late, stopped, silent, crashed])
    assert.equal(one.before[0], "ask");
  assert.deepEqual([...silent.before, ...silent.after], ["ask", "lost"]);
  assert.deepEqual([...waiting.before, ...waiting.after], ["ask"]);
  assert.match(waiting.ended, /outcome unknown/);
  assert.deepEqual([late.before, late.after.includes("lost")], [["ask"], true]);
  assert.deepEqual(stopped.before, ["ask"]);
  assert.ok(stopped.after.includes("lost"));
  // It may have done what it was asked for, so this is not a refusal.
  assert.deepEqual(crashed.after, ["lost"]);
  assert.match(crashed.ended, /has crashed/);
  const all = Object.values(result.cases).flatMap((c) => c.after);
  assert.equal([...all, ...result.rest].filter((k) => k === "lost").length, 5);
  assert.deepEqual(result.errors, ["/apps/crashed crashed: broken"]);
});

test("local observation isolates fan-out and repairs the last update after inbox pressure", async (t) => {
  const server = await browserServer();
  t.after(() => new Promise((r) => server.close(r)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const result = await page.evaluate(async () => {
    const { BrowserHost } = await import("/runtime/browser/host.mjs");
    const h = await BrowserHost.create({
      wasmModule: "/work/browser/aos_browser.js",
      trustedActors: true,
    });
    const spec = {
      actorType: "fixture",
      description: "Local fan-out",
      messages: {
        pause: {
          directions: ["incoming"],
          description: "Hold",
          schema: { type: "object" },
        },
      },
    };
    const source = h.register("/web/source", spec, () => {});
    const slow = [],
      first = [],
      second = [],
      replacement = [];
    const hold = Promise.withResolvers(),
      resumed = Promise.withResolvers();
    const ids = new Set();
    function viewer(name, events) {
      return h.register("/web/" + name, spec, async (e) => {
        if (e.message.type === "pause") return hold.promise;
        const { sequence, record } = e.message.payload;
        ids.add(e.id);
        events.push([
          sequence,
          record.type,
          record.payload?.set?.value ?? record.revision,
        ]);
        if (record.payload) record.payload.set.value = "mutated";
        if (events === slow) resumed.resolve();
      });
    }
    const blocked = viewer("blocked", slow),
      a = viewer("first", first),
      b = viewer("second", second);
    for (const w of [a, blocked, b])
      await h.rpc(w, source.actor, "_observe.state");
    try {
      for (;;) await h.route(h.envelope(h.driver, blocked.actor, "pause", {}));
    } catch (error) {
      if (!String(error).includes("inbox full")) throw error;
    }
    const original = h.core;
    let sharing;
    h.core = (req) => {
      const result = original(req);
      if (
        req.op === "drain" &&
        req.actor === source.actor &&
        result.batch.length &&
        !sharing
      )
        sharing = [
          result.records.length,
          result.batch.map(({ local, record }) => [local.to, record]),
        ];
      return result;
    };
    await h.view(source, { value: "one" });
    await Promise.all([a.queue, b.queue]);
    const before = slow.length;
    hold.resolve();
    await resumed.promise;
    await blocked.queue;
    await h.stop(b);
    const next = viewer("second", replacement);
    const stale = await h
      .route(h.envelope(h.driver, b.actor, "pause", {}))
      .then(
        () => false,
        (e) => String(e).includes("ActorGone"),
      );
    // An oversized update must never enter a mailbox. The small resync must.
    await h.view(source, { value: "x".repeat(65536) });
    await Promise.all([a.queue, blocked.queue, next.queue]);
    await h.view(source, { value: "three" });
    await Promise.all([a.queue, blocked.queue, next.queue]);
    const pending = h.core({ op: "pending" });
    await h.close();
    return {
      slow,
      first,
      second,
      replacement,
      before,
      stale,
      pending,
      sharing,
      ids: ids.size,
      errors: h.errors,
    };
  });
  assert.deepEqual(result.errors, []);
  assert.equal(result.before, 0);
  assert.equal(result.stale, true);
  assert.equal(result.pending, 0);
  assert.deepEqual(result.sharing, [
    1,
    [
      ["/web/first", 0],
      ["/web/second", 0],
    ],
  ]);
  assert.deepEqual(result.replacement, []);
  const change = [1, "state-changed", "one"];
  assert.deepEqual(result.second, [change]);
  const tail = [
    [3, "state.resync", 2],
    [4, "state-changed", "three"],
  ];
  assert.deepEqual(result.first, [change, ...tail]);
  assert.deepEqual(result.slow, [
    [2, "state.resync", 1],
    [4, "state.resync", 2],
    [5, "state-changed", "three"],
  ]);
  assert.equal(result.ids, 7);
});

test("the browser runtime observes a blocked handler and its failure without granting commands", async (t) => {
  const server = await browserServer();
  t.after(() => new Promise((r) => server.close(r)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const result = await page.evaluate(async () => {
    const { BrowserHost } = await import("/runtime/browser/host.mjs");
    const h = await BrowserHost.create({
      wasmModule: "/work/browser/aos_browser.js",
    });
    const d = {
      actorType: "fixture",
      description: "runtime actor",
      messages: {
        work: {
          directions: ["incoming"],
          description: "Work",
          schema: { type: "object" },
        },
      },
    };
    let enter, unblock, done;
    const began = new Promise((r) => (enter = r)),
      hold = new Promise((r) => (unblock = r)),
      ended = new Promise((r) => (done = r));
    const worker = h.register(
      "/web/blocked",
      d,
      async () => {
        enter();
        await hold;
        throw Error("broken");
      },
      false,
    );
    const records = [];
    const observer = h.register(
      "/web/observer",
      d,
      (e) => {
        if (e.message.type !== "_observation")
          throw Error("command reached observer");
        const r = e.message.payload.record;
        records.push(r);
        if (r.type === "span.ended" && r.name === "process") done(r);
      },
      true,
    );
    const deny = async (fn) => {
      try {
        await fn();
        return false;
      } catch {
        return true;
      }
    };
    const denied = await deny(() => h.rpc(worker, observer.actor, "work"));
    const pending = h
      .rpc(observer, worker.actor, "work")
      .catch((e) => String(e));
    await began;
    const { metrics } = await h.rpc(observer, worker.actor, "_observe.metrics");
    const watch = await h.rpc(observer, worker.actor, "_observe.traces");
    const forged = await deny(() =>
      h.route(
        h.envelope(worker, observer.actor, "_observation", {
          ...watch,
          watch: "bogus",
          sequence: 1,
          record: { type: "work" },
        }),
      ),
    );
    unblock();
    const [error, end] = await Promise.all([pending, ended]);
    const after = await h.rpc(observer, worker.actor, "_observe.metrics");
    await h.rpc(observer, worker.actor, "_unobserve", { watch: watch.watch });
    const stillDenied = await deny(() => h.rpc(worker, observer.actor, "work"));
    await h.close();
    return {
      denied,
      forged,
      stillDenied,
      error,
      end,
      metrics,
      after: after.metrics,
    };
  });
  assert.equal(result.denied, true);
  assert.equal(result.forged, true);
  assert.equal(result.stillDenied, true);
  assert.equal(result.metrics.active, 1);
  assert.match(result.error, /broken/);
  assert.equal(result.end.outcome, "failed");
  assert.ok(result.end.durationMs >= 0 && result.end.queueMs >= 0);
  assert.equal(result.after.operations.work.errors, 1);
});

test("the Shell follow indicator tracks authorized readers independently of generic observation", async (t) => {
  const server = await browserServer();
  t.after(() => new Promise((r) => server.close(r)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const result = await page.evaluate(async () => {
    const { BrowserHost } = await import("/runtime/browser/host.mjs");
    const { startScreenService } = await import(
      "/apps/ipp/web/screen-service.mjs"
    );
    const host = await BrowserHost.create({
      wasmModule: "/work/browser/aos_browser.js",
    });
    const indicators = [],
      given = [];
    const service = await startScreenService(
      host,
      { read: () => ({ text: "private visual content", given: [7] }) },
      () => {},
      {
        reading: {
          follow: (names) => indicators.push(names),
          light: (numbers) => given.push(numbers),
        },
      },
    );
    const { actor } = service;
    const {
      authorization: { resource },
    } = await host.call("/web/_registry", "registry.describe", {
      address: actor.address,
    });
    const auth = (op, args) => host.call("/web/_auth", "auth." + op, args);
    let resolve;
    const delivered = new Promise((done) => {
      resolve = done;
    });
    const reader = host.register(
      "/web/reader",
      {
        actorType: "reader",
        description: "Read a protected view",
        messages: {},
      },
      (e) => resolve(e.message.payload.record),
      false,
    );
    await host.call(actor, "_observe.state");
    const snapshot = await host.call(actor, "get-state");
    const before = indicators.slice();
    const follow = () => host.rpc(reader, actor, "shell.follow");
    const denied = () =>
      follow().then(
        () => "",
        (e) => String(e),
      );
    const initialDenial = await denied();
    const role = await auth("roles.publish", {
      name: "follow-only",
      expectedRevision: 0,
      permissions: [
        { resourceType: resource.resourceType, action: "shell.follow" },
      ],
    });
    await auth("roles.activate", { role: role.id, revision: 1 });
    const binding = await auth("roles.assign", {
      role: role.id,
      expectedRevision: 1,
      subject: reader.actor.id,
      scope: { kind: "resource", id: resource.id, descendants: false },
    });
    await follow();
    const record = await delivered;
    await auth("roles.revoke", { binding: binding.id });
    const finalDenial = await denied();
    const after = indicators.slice();
    await host.close();
    return {
      snapshot,
      before,
      record,
      initialDenial,
      finalDenial,
      after,
      given,
    };
  });
  assert.doesNotMatch(
    JSON.stringify(result.snapshot),
    /private visual content/,
  );
  assert.deepEqual(result.before, []);
  assert.match(result.initialDenial, /PermissionDenied/);
  assert.equal(result.record.payload.text, "private visual content");
  assert.match(result.finalDenial, /PermissionDenied/);
  // The sign names who follows. What they got is marked for the user, and that
  // list is not part of what they get.
  assert.deepEqual(result.after, [["/web/reader"], []]);
  assert.deepEqual(result.given, [[7]]);
  assert.equal(result.record.payload.given, undefined);
});

test("revocation during a checkpoint preserves the committed version and denies subsequent work", async (t) => {
  const server = await browserServer();
  t.after(() => new Promise((r) => server.close(r)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const result = await page.evaluate(async () => {
    const { BrowserHost } = await import("/runtime/browser/host.mjs");
    const h = await BrowserHost.create({
      wasmModule: "/work/browser/aos_browser.js",
    });
    const d = {
      actorType: "worker",
      description: "Exercise a save during cancellation",
      messages: {
        work: {
          directions: ["incoming"],
          description: "Work",
          schema: { type: "object" },
        },
      },
    };
    const requester = h.register("/web/requester", d, () => {}, false);
    const started = Promise.withResolvers(),
      storage = Promise.withResolvers(),
      completed = Promise.withResolvers();
    const target = h.register(
      "/web/saver",
      d,
      async (e) => {
        const save = () =>
          h.dispatch(target, {
            op: "checkpoint",
            cause: e.id,
            args: { view: { saved: true } },
          });
        try {
          const { version } = await save();
          const after = await save().then(
            () => "accepted",
            (e) => String(e),
          );
          completed.resolve({ version, after });
        } catch (e) {
          completed.reject(e);
        }
      },
      false,
    );
    target.build = { package: "saver" };
    target.managedState = async () => {
      started.resolve();
      await storage.promise;
      return { version: 1 };
    };
    const {
      authorization: { resource },
    } = await h.call("/web/_registry", "registry.describe", {
      address: target.actor.address,
    });
    const auth = (op, args) => h.call("/web/_auth", "auth." + op, args);
    const role = await auth("roles.publish", {
      name: "save-work",
      expectedRevision: 0,
      permissions: [{ resourceType: resource.resourceType, action: "work" }],
    });
    await auth("roles.activate", { role: role.id, revision: 1 });
    const binding = await auth("roles.assign", {
      role: role.id,
      expectedRevision: 1,
      subject: requester.actor.id,
      scope: { kind: "all" },
    });
    const request = h
      .rpc(requester, target.actor, "work")
      .catch((e) => String(e));
    await started.promise;
    await auth("roles.revoke", { binding: binding.id, mode: "running" });
    storage.resolve();
    const result = { error: await request, ...(await completed.promise) };
    await h.close();
    return result;
  });
  assert.match(result.error, /DeliveryCancelled/);
  assert.equal(result.version, 1);
  assert.match(result.after, /DeliveryCancelled/);
});

async function browserProbe(t, contents) {
  const compile = async (options) => {
    const { outputFiles } = await bundle({
      ...options,
      bundle: true,
      external: ["@aos"],
      format: "cjs",
      write: false,
    });
    return outputFiles[0].text;
  };
  const probe = {
    id: "probe",
    package: "@test/probe",
    version: "1.0.0",
    platform: "browser",
    entry: "/probe.ts",
    files: {
      "/aos.js": await compile({ entryPoints: ["packages/aos/index.ts"] }),
      "/probe.js": await compile({
        stdin: {
          contents,
          loader: "ts",
          resolveDir: process.cwd(),
        },
      }),
    },
    imports: { "/probe.ts": { "@aos": "/aos.ts" }, "/aos.ts": {} },
  };
  const server = await browserServer();
  const browser = await chromium.launch();
  t.after(async () => {
    // The server waits for every connection, also one the browser never used.
    await browser.close();
    await new Promise((r) => server.close(r));
  });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  return { page, probe, bridge: await readFile("runtime/js/actor.js", "utf8") };
}

test("a failed report ends one delivery and leaves the actor's mailbox and stop hook working", async (t) => {
  const { page, probe, bridge } = await browserProbe(
    t,
    `
    import {defineActor, message} from "@aos";
    export default defineActor({
      description: {actorType: "probe", description: "Probe", messages: {
        work: message(["incoming"], "Work for a moment or until cancelled"),
        echo: message(["incoming"], "Answer"),
        unsendable: message(["incoming"], "Fail to answer"),
        result: message(["outgoing"], "Answer"),
        stopped: message(["outgoing"], "The stop hook ran"),
      }},
      initialState: {},
      async receive(m, ctx) {
        if (m.message.type === "work") {
          await ctx.send("/web/witness", "stopped", {phase: "working"});
          if (m.message.payload.cancel) {
            await ctx.cancellation.wait();
            await ctx.sleep(1);
          } else await ctx.sleep(300);
        }
        const ok = m.message.type === "unsendable" ? () => {} : true;
        await ctx.reply(m, "result", {ok: ok as never});
      },
      async stop(ctx) {
        await ctx.send("/web/witness", "stopped", {phase: "stopped"});
      },
    });`,
  );
  const results = await page.evaluate(
    async ({ probe, bridge }) => {
      const { BrowserHost } = await import("/runtime/browser/host.mjs");
      const h = await BrowserHost.create({
        wasmModule: "/work/browser/aos_browser.js",
        bridge,
      });
      const auth = (op, args) => h.call("/web/_auth", "auth." + op, args);
      const plain = { actorType: "plain", description: "Plain", messages: {} };
      const results = {};
      for (const how of ["caller removed", "work cancelled"]) {
        const cancel = how === "work cancelled";
        const phases = [];
        let working;
        const began = new Promise((r) => (working = r));
        const witness = h.register(
          "/web/witness",
          { ...plain, messages: probe.accepts },
          (e) => {
            phases.push(e.message.payload.phase);
            working();
          },
          true,
        );
        const actor = await h.spawn("/web/probe", probe, {}, { trusted: true });
        const caller = h.register("/web/caller", plain, () => {}, false);
        const { authorization } = await h.call(
          "/web/_registry",
          "registry.describe",
          { address: actor.actor.address },
        );
        const { resource } = authorization;
        const role = await auth("roles.publish", {
          name: cancel ? "cancelled-work" : "orphaned-work",
          expectedRevision: 0,
          permissions: [
            { resourceType: resource.resourceType, action: "work" },
          ],
        });
        await auth("roles.activate", { role: role.id, revision: 1 });
        const binding = await auth("roles.assign", {
          role: role.id,
          expectedRevision: 1,
          subject: caller.actor.id,
          scope: { kind: "resource", id: resource.id, descendants: false },
        });
        h.rpc(caller, actor.actor, "work", { cancel }).catch(() => {});
        await began;
        if (cancel)
          await auth("roles.revoke", { binding: binding.id, mode: "running" });
        else h.remove(caller);
        const ask = (type) =>
          h.rpc(h.driver, actor.actor, type, {}, undefined, 5000).catch(String);
        const unsendable = (await ask("unsendable")).includes("cloned");
        const answer = await ask("echo");
        const stop = await h.stop(actor).then(() => "stopped", String);
        results[how] = { unsendable, answer, stop, phases };
        if (cancel) h.remove(caller);
        h.remove(witness);
      }
      await h.close();
      return results;
    },
    {
      probe: {
        ...probe,
        accepts: {
          stopped: {
            directions: ["incoming"],
            description: "Progress of the probe",
            schema: { type: "object" },
          },
        },
      },
      bridge,
    },
  );
  const working = {
    unsendable: true,
    answer: { ok: true },
    stop: "stopped",
    phases: ["working", "stopped"],
  };
  assert.deepEqual(results, {
    "caller removed": working,
    "work cancelled": working,
  });
});

test("changing a message ID in a worker cannot strand the original delivery", async (t) => {
  const { page, probe, bridge } = await browserProbe(
    t,
    `
    import {defineActor, message} from "@aos";
    export default defineActor({
      description: {actorType: "probe", description: "Probe", messages: {
        edit: message(["incoming"], "Change the message ID"),
        echo: message(["incoming"], "Answer"),
        result: message(["outgoing"], "Answer"),
      }},
      initialState: {},
      async receive(m, ctx) {
        if (m.message.payload.fail) {
          m.id = "changed";
          throw Error("failed after editing");
        }
        await ctx.reply(m, "result", {ok: true});
        if (m.message.type === "edit") m.id = "changed";
      },
    });`,
  );
  const result = await page.evaluate(
    async ({ probe, bridge }) => {
      const { BrowserHost } = await import("/runtime/browser/host.mjs");
      const h = await BrowserHost.create({
        wasmModule: "/work/browser/aos_browser.js",
        bridge,
      });
      try {
        const { actor } = await h.spawn("/web/probe", probe);
        // More sequential replies than the mailbox can hold at once.
        for (let i = 0; i < 129; i++) await h.call(actor, "edit");
        const error = await h
          .rpc(h.driver, actor, "edit", { fail: true }, undefined, 5000)
          .catch(String);
        // The worker serializes handlers, so all edits have now settled.
        const echo = await h.call(actor, "echo");
        const { outstanding, recent } = h.core({
          op: "auth",
          caller: actor,
          operation: "deliveries",
          args: {},
        });
        return {
          error,
          echo,
          pending: outstanding.filter((d) => d.type === "edit").length,
          statuses: recent
            .filter((d) => d.type === "edit")
            .map((d) => d.status),
        };
      } finally {
        await h.close();
      }
    },
    { probe, bridge },
  );
  assert.match(result.error, /failed after editing/);
  assert.deepEqual(result.echo, { ok: true });
  assert.equal(result.pending, 0);
  assert.deepEqual(result.statuses, [
    ...Array(129).fill("completed"),
    "failed",
  ]);
});
