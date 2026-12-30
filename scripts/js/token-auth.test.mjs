import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { chromium } from "@playwright/test";
import { connect, host } from "./semantic-transport.mjs";

const source = `
import {defineActor,message,type ActorRef,type ResourceRef,type LaunchGrant} from "@aos";
let resource:ResourceRef, cancelled=false, blocked=false;
export default defineActor({description:{actorType:"token-probe",description:"Cross-host token integration fixture",messages:Object.fromEntries(["forward","hold","increment","status","try-send","launch","watch-state"].map(k=>[k,message(["incoming"],k)]).concat([["result",message(["outgoing"],"Result")]]))},initialState:{holding:false as boolean,count:0,accepted:false as boolean,outcomes:[] as string[]},
async start(ctx){resource=(await ctx.auth.identity()).resource;},
async receiveObservation(m,ctx){
 await ctx.update(s=>{s.outcomes.push(JSON.stringify(m.message.payload));});
},
async receive(m,ctx){const p=m.message.payload;
if(m.message.type==="watch-state"){
 const {watch}=await ctx.observe(p.source as ActorRef,"state");
 await ctx.reply(m,"result",{watch});
}else if(m.message.type==="launch"){
 try {
   const actor=await ctx.spawnScoped({name:"checked",package:"@test/tokens",version:"1.0.0",profiles:p.profiles as string[],grants:p.grants as LaunchGrant[]});
   await ctx.reply(m,"result",{actor});
 } catch(e) { await ctx.reply(m,"result",{error:String(e)}); }
}else if(m.message.type==="try-send"){
 let error="";
 try { await ctx.send(p.to as ActorRef,"health"); } catch (e) { error=(e as Error).message; }
 await ctx.reply(m,"result",{error});
}else if(m.message.type==="forward"){
 await ctx.retain();
 void ctx.call(p.to as string,p.type as string,p.payload as {}).then(()=>ctx.update(s=>{s.outcomes.push("completed");})).catch(e=>ctx.update(s=>{s.outcomes.push(String(e));})).finally(()=>ctx.release());
 await ctx.reply(m,"result",{started:true});
}else if(m.message.type==="hold"){
 await ctx.update(s=>{s.holding=true;});
 if(p.cancel){await ctx.cancellation.wait();cancelled=await ctx.cancellation.requested();try{await ctx.auth.caller.can("increment",resource);}catch(e){blocked=String(e).includes("DeliveryCancelled");}}
 else {await ctx.sleep(2000);const accepted=await ctx.auth.caller.can("increment",resource);await ctx.update(s=>{s.holding=false;s.accepted=accepted;});await ctx.reply(m,"result",{accepted});}
}else if(m.message.type==="increment"){await ctx.update(s=>{s.count++;});await ctx.reply(m,"result",{count:ctx.state.count});}
else await ctx.reply(m,"result",{cancelled,blocked,...ctx.state});
}});`;
const pkg = {
  manifest: {
    manifestVersion: 1,
    name: "@test/tokens",
    version: "1.0.0",
    description: "Token acceptance and revocation",
    exports: { ".": "./index.ts" },
    dependencies: { "@aos": "^2.0.0" },
  },
  modules: { "./index.ts": source },
};
const until = async (fn, predicate) => {
  const deadline = Date.now() + 10000;
  for (;;) {
    const value = await fn();
    if (predicate(value)) return value;
    if (Date.now() > deadline)
      throw new Error(`Timed out: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

async function withTokenHosts(run) {
  const state = await mkdtemp(join(tmpdir(), "aos-tokens-"));
  let native, peer, server, browser, page;
  try {
    native = await host([
      "js",
      "--state",
      state,
      "--root",
      process.cwd(),
      "--mode",
      "serve-fixture",
      // Both token probes import only @aos. Keep unrelated providers and
      // language servers out of the host's cold-start deadline.
      ...[
        "@rust",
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
        "@aos/code-editor",
        "@aos/filesystem",
        "@aos/process",
        "@aos/counter",
      ].flatMap((name) => ["--exclude-package", name]),
    ]);
    peer = await connect(native.endpoint);
    await peer.call("/js/_packages", "packages.publish", { package: pkg });
    for (const address of ["/js/source", "/js/target"])
      await peer.call("/js/_packages", "packages.spawn", {
        name: pkg.manifest.name,
        version: "1.0.0",
        address,
      });
    const nativeSource = (
      await peer.call("/js/_registry", "registry.describe", {
        address: "/js/source",
      })
    ).actor;
    server = createServer(async (req, res) => {
      const path = resolve(`.${req.url.split("?")[0]}`);
      if (
        path.startsWith(`${process.cwd()}/runtime/browser/`) ||
        path.startsWith(`${process.cwd()}/work/browser/`)
      ) {
        try {
          res.setHeader(
            "Content-Type",
            path.endsWith(".wasm") ? "application/wasm" : "text/javascript",
          );
          res.end(await readFile(path));
        } catch {
          res.writeHead(404);
          res.end();
        }
      } else res.end("<!doctype html><body>Token integration</body>");
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    browser = await chromium.launch();
    page = await browser.newPage();
    page.on("pageerror", (e) => console.error("browser", e));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const browserIdentity = await page.evaluate(
      async ({ endpoint, bridge }) => {
        const { BrowserHost } = await import("/runtime/browser/host.mjs");
        const h = await BrowserHost.create({
          wasmModule: "/work/browser/aos_browser.js",
          namespace: "/web",
          bridge,
          packageHost: "/native",
          storage: `token-${crypto.randomUUID()}`,
        });
        window.aos = h;
        await h.connect(endpoint, "/native");
        const build = await h.getBuild("@test/tokens", "1.0.0");
        await h.spawn("/web/target", build);
        return h.driver.actor;
      },
      {
        endpoint: native.endpoint,
        bridge: await readFile("runtime/js/actor.js", "utf8"),
      },
    );
    const web = (address, type, payload = {}) =>
      page.evaluate(
        ({ address, type, payload }) => window.aos.call(address, type, payload),
        { address, type, payload },
      );
    const nativeCall = (address, type, payload = {}) =>
      peer.call(address, type, payload);
    await run({ page, web, nativeCall, nativeSource, browserIdentity });
  } finally {
    await page?.evaluate(() => window.aos?.close());
    await browser?.close();
    await new Promise((r) => (server ? server.close(r) : r()));
    peer?.close();
    await native?.close();
    await rm(state, { recursive: true, force: true });
  }
}

test("JWT permissions and queued/running revocation across native and browser hosts", {
  timeout: 180000,
}, async () => {
  await withTokenHosts(async (hosts) => {
    const { page, web, nativeCall, nativeSource, browserIdentity } = hosts;
    // The development launcher bootstraps connected controllers. Explicitly remove
    // that bootstrap grant from the browser caller before measuring scoped access.
    const boot = (
      await nativeCall("/js/_auth", "auth.catalog", {
        subject: browserIdentity.id,
      })
    ).bindings;
    for (const binding of boot)
      await nativeCall("/js/_auth", "auth.roles.revoke", {
        binding: binding.id,
      });
    await assert.rejects(
      web("/native/target", "increment"),
      /PermissionDenied/,
    );
    const reports = [];
    for (const direction of ["native-to-browser", "browser-to-native"]) {
      const remote = direction === "native-to-browser";
      const admin = remote ? web : nativeCall,
        prefix = remote ? "/web" : "/js",
        target = `${prefix}/target`,
        subject = remote ? nativeSource.id : browserIdentity.id;
      const resource = (
        await admin(`${prefix}/_registry`, "registry.describe", {
          address: target,
        })
      ).authorization.resource;
      const role = await admin(`${prefix}/_auth`, "auth.roles.publish", {
        name: "token-caller",
        expectedRevision: 0,
        permissions: ["hold", "increment"].map((action) => ({
          resourceType: resource.resourceType,
          action,
        })),
      });
      await admin(`${prefix}/_auth`, "auth.roles.activate", {
        role: role.id,
        revision: 1,
      });
      const initial = (await admin(target, "get-state")).state.count;
      for (const mode of ["future", "queued", "running"]) {
        const binding = await admin(`${prefix}/_auth`, "auth.roles.assign", {
          expectedRevision: 1,
          subject,
          role: role.id,
          scope: { kind: "resource", id: resource.id, descendants: false },
        });
        if (mode === "future") {
          if (remote) {
            await nativeCall("/js/source", "forward", {
              to: "/web/target",
              type: "status",
              payload: {},
            });
            const denied = await until(
              () => nativeCall("/js/source", "get-state"),
              (value) => value.state.outcomes.length > 0,
            );
            assert.match(denied.state.outcomes.at(-1), /PermissionDenied/);
          } else
            await assert.rejects(
              web("/native/target", "status"),
              /PermissionDenied/,
            );
        }
        const outcomes = [];
        const send = async (type, payload = {}) => {
          if (remote)
            return nativeCall("/js/source", "forward", {
              to: "/web/target",
              type,
              payload,
            });
          const promise = web("/native/target", type, payload).then(
            (value) => ({ value }),
            (error) => ({ error: String(error) }),
          );
          outcomes.push(promise);
        };
        await send("hold", { cancel: mode === "running" });
        await until(
          () => admin(target, "get-state"),
          (v) => v.state.holding,
        );
        await send("increment");
        const delivery = await until(
          () => admin(`${prefix}/_auth`, "auth.deliveries", { all: true }),
          (v) =>
            v.outstanding.filter(
              (d) =>
                d.recipient.address === target &&
                d.sender.id === subject &&
                ["hold", "increment"].includes(d.type),
            ).length === 2,
        );
        const active = delivery.outstanding.filter(
          (d) => d.recipient.address === target && d.sender.id === subject,
        );
        assert.deepEqual(active.map((d) => d.status).sort(), [
          "processing",
          "queued",
        ]);
        assert.equal(
          new Set(active.map((d) => d.token)).size,
          1,
          "same grant is shared by queued and active work",
        );
        assert.equal(typeof active[0].token, "string");
        const revoked = await admin(`${prefix}/_auth`, "auth.roles.revoke", {
          binding: binding.id,
          mode,
          reason: `integration ${mode}`,
        });
        assert.equal(revoked.dropped, mode === "future" ? 0 : 1);
        assert.equal(revoked.cancellationRequested, mode === "running" ? 1 : 0);
        if (mode !== "running") {
          const store = await admin(`${prefix}/_auth`, "auth.tokens", {
            token: active[0].token,
          });
          const held = store.entries.find(
            (entry) => entry.id === active[0].token,
          );
          assert.equal(held.revocation.reason, `integration ${mode}`);
          assert.equal(held.revocation.mode, mode);
          assert.equal(typeof held.revocation.revokedAt, "number");
        }
        // Wait for direct replies first. Each inspection of the native delivery
        // history adds another entry, which can exhaust the control frame while
        // the actor is still deliberately holding the first request.
        if (!remote) {
          const result = await Promise.all(outcomes);
          if (mode === "future") assert.equal(result[0].value.accepted, true);
          else assert.match(result[1].error, /DeliveryCancelled/);
        }
        await until(
          () => admin(`${prefix}/_auth`, "auth.deliveries", { all: true }),
          (v) =>
            !v.outstanding.some(
              (d) => d.recipient.address === target && d.sender.id === subject,
            ),
        );
        const status = await admin(target, "status");
        assert.equal(
          status.count,
          initial + 1,
          "only the future-mode queued increment executes",
        );
        if (mode === "running") {
          assert.equal(status.cancelled, true);
          assert.equal(status.blocked, true);
        } else assert.equal(status.accepted, true);
        const tokens = await admin(`${prefix}/_auth`, "auth.tokens");
        assert.ok(
          !/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(
            JSON.stringify(tokens),
          ),
          "inspection never exposes JWTs",
        );
        reports.push({
          direction,
          mode,
          dropped: revoked.dropped,
          cancelled: revoked.cancellationRequested,
        });
      }
      if (!remote)
        await assert.rejects(
          web("/native/target", "increment"),
          /PermissionDenied/,
        );
    }
    assert.equal(reports.length, 6);
    const errors = await page.evaluate(() => window.aos.errors);
    assert.deepEqual(errors, []);
  });
});

test("ActorRef routes across a mount and retired subscribers do not follow reused names", {
  timeout: 100000,
}, async () => {
  await withTokenHosts(async (hosts) => {
    const { page, web, nativeCall, nativeSource } = hosts;
    const source = { ...nativeSource, address: "/native/source" };
    assert.equal((await web(source, "health")).status, "ok");
    await assert.rejects(
      web({ ...source, address: "/native/target" }, "health"),
      /ActorGone/,
    );
    await assert.rejects(
      web({ ...source, address: "/native/*" }, "health"),
      /exact address/,
    );
    const register = () =>
      page.evaluate(() => {
        const h = window.aos;
        const address = "/web/watch";
        const watcher = h.register(
          address,
          {
            actorType: "watcher",
            description: "Observe one mounted actor",
            messages: {
              "state-changed": {
                directions: ["incoming"],
                description: "Receive updates",
                schema: { type: "object" },
              },
            },
          },
          async (notice) => window.notices.push(notice),
          true,
        );
        return watcher.actor;
      });
    const first = await register();
    await page.evaluate(async (source) => {
      window.notices = [];
      const h = window.aos;
      await h.rpc(h.entries.get("/web/watch"), source, "_observe.state", {});
    }, source);
    await nativeCall("/js/source", "increment");
    await page.waitForFunction(() => window.notices.length === 1, undefined, {
      timeout: 5000,
    });
    const event = await page.evaluate(() => window.notices[0]);
    assert.equal(event.message.type, "_observation");
    assert.equal(event.message.payload.record.type, "state-changed");
    assert.equal(event.to_id, first.id);
    assert.deepEqual(event.from, source);
    await page.evaluate(() => {
      const h = window.aos;
      h.remove(h.entries.get("/web/watch"));
    });
    const replacement = await register();
    assert.notEqual(first.id, replacement.id);
    await assert.rejects(web(first, "health"), /ActorGone/);
    for (const [caller, address] of [
      [web, "/web/target"],
      [nativeCall, "/js/source"],
    ])
      assert.deepEqual(await caller(address, "try-send", { to: first }), {
        error: "ActorGone",
      });
    await nativeCall("/js/source", "increment");
    const retired = await until(
      () => nativeCall("/js/source", "get-state"),
      (view) => view.observation.observers === 0,
    );
    assert.equal(retired.observation.state, false);
    assert.equal(
      (await nativeCall("/js/source", "get-state")).observation.state,
      false,
    );
    assert.equal(await page.evaluate(() => window.notices.length), 1);
    assert.deepEqual(await page.evaluate(() => window.aos.errors), []);
  });
});

test("browser state reaches two native watches while a local watch is revoked", async () => {
  await withTokenHosts(async ({ page, web, nativeCall }) => {
    const address = "/web/target";
    const {
      actor: source,
      authorization: { resource },
    } = await web("/web/_registry", "registry.describe", { address });
    const auth = (op, args) => web("/web/_auth", "auth." + op, args);
    const role = await auth("roles.publish", {
      name: "state-viewer",
      expectedRevision: 0,
      permissions: ["_observe.state", "get-state"].map((action) => ({
        resourceType: resource.resourceType,
        action,
      })),
    });
    await auth("roles.activate", { role: role.id, revision: 1 });
    const local = await page.evaluate(() => {
      const h = window.aos;
      window.localUpdates = [];
      const observer = h.register(
        "/web/viewer",
        { actorType: "viewer", description: "Local viewer", messages: {} },
        (event) => {
          const { record, sequence } = event.message.payload;
          window.localUpdates.push([sequence, record.payload.set.count]);
          record.payload.set.count = -1;
        },
        false,
      );
      return observer.actor;
    });
    const binding = await auth("roles.assign", {
      expectedRevision: 1,
      subject: local.id,
      role: role.id,
      scope: { kind: "resource", id: resource.id, descendants: false },
    });
    const observe = () =>
      page.evaluate(
        ({ local, source }) => {
          const h = window.aos;
          return h.rpc(h.entries.get(local.address), source, "_observe.state");
        },
        { local, source },
      );
    await observe();
    const watches = new Map();
    for (const target of ["/js/source", "/js/target"]) {
      const { actor } = await nativeCall("/js/_registry", "registry.describe", {
        address: target,
      });
      await auth("roles.assign", {
        expectedRevision: 1,
        subject: actor.id,
        role: role.id,
        scope: { kind: "resource", id: resource.id, descendants: false },
      });
      const { watch } = await nativeCall(target, "watch-state", { source });
      watches.set(target, watch);
    }
    assert.equal(new Set(watches.values()).size, 2);
    for (const count of [1, 2]) {
      if (count === 2) {
        await auth("roles.revoke", { binding: binding.id });
      }
      await web(address, "increment");
      let record;
      for (const [target, watch] of watches) {
        const { state } = await until(
          () => nativeCall(target, "get-state"),
          (v) => v.state.outcomes.length === count,
        );
        const p = JSON.parse(state.outcomes.at(-1));
        assert.deepEqual(p.source, source);
        assert.equal(p.sequence, count);
        assert.equal(p.watch, watch);
        assert.equal(p.record.payload.set.count, count);
        record ??= p.record;
        assert.deepEqual(p.record, record);
      }
      const updates = await page.evaluate(async (local) => {
        await window.aos.entries.get(local.address).queue;
        return window.localUpdates;
      }, local);
      assert.deepEqual(updates, [[1, 1]]);
    }
    await assert.rejects(observe(), /PermissionDenied/);
  });
});

test("policy churn renews only rejected deliveries to the original actor", async () => {
  const { sendTokenMessage, tokenFrame } = await import(
    "../../runtime/browser/token-link.mjs"
  );
  const envelope = {
    id: "m1",
    from: { id: "browser:1" },
    to: "/local/codex/session",
    message: { type: "chat.send" },
  };
  for (const scenario of ["renew", "changed", "denied", "stale", "exhausted"]) {
    let acquisitions = 0,
      deliveries = 0;
    const host = {
      core(op) {
        if (
          scenario === "stale" &&
          op.op === "tokens.import" &&
          op.token === "token1"
        )
          throw Error("PermissionDenied: token revoked");
      },
    };
    const peer = {
      issuer: "issuer",
      tokenCache: new Map(),
      tokenRequests: new Map(),
      ws: {
        readyState: WebSocket.OPEN,
        bufferedAmount: 0,
        send(text) {
          const {
            auth,
            envelope: { id },
          } = JSON.parse(text);
          if (auth === "acquire") {
            acquisitions++;
            const actor = {
              id:
                scenario === "changed" && acquisitions > 1
                  ? "replacement"
                  : "original",
              address: envelope.to,
            };
            void tokenFrame(host, peer, {
              auth: "granted",
              id,
              grants: [{ actor, token: "token" + acquisitions }],
            });
          } else {
            assert.equal(auth, "delivery");
            deliveries++;
            const retry =
              scenario !== "denied" &&
              (scenario === "exhausted" || deliveries < 3);
            void tokenFrame(host, peer, {
              auth: "accepted",
              id,
              target: envelope.to,
              error: retry
                ? "token revoked"
                : scenario === "denied"
                  ? "PermissionDenied"
                  : null,
              retry,
            });
          }
        },
      },
    };
    const result = sendTokenMessage(host, peer, envelope);
    if (scenario === "changed" || scenario === "denied") {
      await assert.rejects(result, /Recipient changed|PermissionDenied/);
      assert.equal(deliveries, 1);
    } else if (scenario === "exhausted") {
      await assert.rejects(result, /token revoked/);
      assert.equal(deliveries, 5);
    } else {
      await result;
      assert.equal(deliveries, 3);
      assert.equal(acquisitions, scenario === "stale" ? 4 : 3);
    }
  }
});

// A peer whose answers the test gives by hand.
function manualPeer(deliver) {
  const sent = [];
  const host = { core() {}, deliver };
  const peer = {
    issuer: "issuer",
    tokenCache: new Map(),
    tokenRequests: new Map(),
    refused: new Map(),
    accepting: new Map(),
    ws: {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: (text) => sent.push(JSON.parse(text)),
    },
  };
  return { host, peer, sent };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a browser message waits only behind earlier ones to the same target", async () => {
  const { sendTokenMessage, tokenFrame } = await import(
    "../../runtime/browser/token-link.mjs"
  );
  const { host, peer, sent } = manualPeer();
  const from = { id: "browser:1" };
  const send = (id, to, type) =>
    sendTokenMessage(host, peer, { id, from, to, message: { type } });
  const grant = (id, address) =>
    tokenFrame(host, peer, {
      auth: "granted",
      id,
      grants: [{ actor: { id: address, address }, token: `for ${id}` }],
    });
  const accept = (id, target, retry = false) =>
    tokenFrame(host, peer, {
      auth: "accepted",
      id,
      target,
      error: retry ? "token revoked" : null,
      retry,
    });
  const frames = () => sent.splice(0).map((f) => `${f.auth} ${f.envelope.id}`);

  const warm = [send("w1", "/js/a", "tick"), send("w2", "/js/b", "tick")];
  await Promise.all([grant("w1", "/js/a"), grant("w2", "/js/b")]);
  await settle();
  await Promise.all([accept("w1", "/js/a"), accept("w2", "/js/b")]);
  await Promise.all(warm);
  frames();

  // The second type needs a grant. The third has one, and still comes after.
  const all = [
    send("1", "/js/a", "tick"),
    send("2", "/js/a", "tock"),
    send("3", "/js/a", "tick"),
    send("4", "/js/b", "tick"),
  ];
  await settle();
  assert.deepEqual(frames(), ["delivery 1", "acquire 2", "delivery 4"]);
  await grant("2", "/js/a");
  await settle();
  assert.deepEqual(frames(), ["delivery 2", "delivery 3"]);
  // All were on their way when the first was refused.
  for (const id of ["1", "2", "3"]) await accept(id, "/js/a", true);
  await settle();
  assert.deepEqual(frames(), ["acquire 1", "acquire 2", "acquire 3"]);
  await grant("3", "/js/a");
  await grant("2", "/js/a");
  await settle();
  assert.deepEqual(frames(), []);
  await grant("1", "/js/a");
  await settle();
  assert.deepEqual(frames(), ["delivery 1", "delivery 2", "delivery 3"]);
  for (const id of ["1", "2", "3"]) await accept(id, "/js/a");
  await accept("4", "/js/b");
  await Promise.all(all);
});

test("a browser accepts nothing past a message whose credential it refused", async () => {
  const { tokenFrame } = await import("../../runtime/browser/token-link.mjs");
  const revoked = new Set(["old"]);
  const accepted = [];
  const { host, peer, sent } = manualPeer(async (envelope, _, token) => {
    if (revoked.has(token)) throw Error("PermissionDenied: token revoked");
    accepted.push(envelope.id);
  });
  host.core = ({ op }) => (op === "tokens.acquire" ? [] : null);
  const frame = (auth, id, to, token) =>
    tokenFrame(host, peer, {
      auth,
      id,
      token,
      envelope: { id, from: { id: "native:1" }, to },
    });
  // Frames can reach the handler in one task.
  await Promise.all([
    frame("delivery", "1", "/web/a", "old"),
    frame("delivery", "2", "/web/a", "good"),
    frame("delivery", "3", "/web/b", "good"),
  ]);
  assert.deepEqual(accepted, ["3"]);
  const answers = new Map(sent.splice(0).map((f) => [f.id, f.retry]));
  assert.deepEqual([...answers].sort(), [
    ["1", true],
    ["2", true],
    ["3", false],
  ]);
  await frame("acquire", "1", "/web/a");
  await Promise.all([
    frame("delivery", "1", "/web/a", "good"),
    frame("delivery", "2", "/web/a", "good"),
  ]);
  assert.deepEqual(accepted, ["3", "1", "2"]);

  // The sender can give up on a message. The next one is refused once.
  await frame("delivery", "4", "/web/a", "old");
  await frame("delivery", "5", "/web/a", "good");
  await frame("delivery", "5", "/web/a", "good");
  assert.deepEqual(accepted, ["3", "1", "2", "5"]);
});

test("Browser resource owner delegates to an exact native actor and revokes its cached access", {
  timeout: 180000,
}, async () => {
  await withTokenHosts(
    async ({ page, web, nativeCall, nativeSource, browserIdentity }) => {
      const auth = (op, args) => web("/web/_auth", "auth." + op, args);
      const address = "/web/target";
      const {
        authorization: { resource },
      } = await web("/web/_registry", "registry.describe", { address });
      const role = await auth("roles.publish", {
        name: "counter-reader",
        expectedRevision: 0,
        permissions: ["increment", "hold"].map((action) => ({
          resourceType: resource.resourceType,
          action,
        })),
      });
      await auth("roles.activate", { role: role.id, revision: 1 });
      const parent = await auth("roles.assign", {
        expectedRevision: 1,
        subject: browserIdentity.id,
        role: role.id,
        scope: { kind: "resource", id: resource.id, descendants: false },
        delegable: true,
      });
      const { grants } = await auth("delegable-grants", {
        address,
        actions: ["increment"],
      });
      assert.deepEqual(
        grants.map((g) => g.id),
        [parent.id],
      );
      await assert.rejects(
        auth("delegable-grants", { address, subject: nativeSource.id }),
        /PermissionDenied/,
      );
      const request = {
        binding: parent.id,
        resource: resource.id,
        to: nativeSource,
        actions: ["increment"],
      };
      await assert.rejects(
        auth("delegate", {
          ...request,
          to: { ...nativeSource, address: "/native/target" },
        }),
        /ActorGone/,
      );
      const child = await auth("delegate", request);
      assert.equal(child.subject, nativeSource.id);
      assert.equal(child.delegation.parent, parent.id);
      assert.equal(parent.roleRevision, 1);
      assert.equal(grants[0].roleRevision, 1);
      assert.equal(child.roleRevision, 1);
      async function forward(type, n) {
        await nativeCall("/js/source", "forward", {
          to: address,
          type,
          payload: {},
        });
        const { state } = await until(
          () => nativeCall("/js/source", "get-state"),
          (v) => v.state.outcomes.length === n,
        );
        return state.outcomes.at(-1);
      }
      assert.equal(await forward("increment", 1), "completed");
      assert.match(await forward("hold", 2), /PermissionDenied/);
      // Changing the default leaves the old parent usable for both renewals
      // and new delegations. A stale assignment review must fail.
      await auth("roles.publish", {
        name: "counter-reader",
        expectedRevision: 1,
        permissions: [{ resourceType: resource.resourceType, action: "hold" }],
      });
      await auth("roles.activate", {
        role: role.id,
        revision: 2,
        expectedActiveRevision: 1,
      });
      await assert.rejects(
        auth("roles.assign", {
          subject: nativeSource.id,
          role: role.id,
          scope: parent.scope,
          expectedRevision: 1,
        }),
        /revision conflict/,
      );
      const spec = { role: role.id, scope: parent.scope };
      await page.evaluate(async () => {
        const h = window.aos;
        const build = await h.getBuild("@test/tokens", "1.0.0");
        await h.spawn("/web/factory", build, {}, { trusted: true });
      });
      const spawn = async (grants, profiles = []) => {
        const { actor, error } = await web("/web/factory", "launch", {
          grants,
          profiles,
        });
        if (error) throw Error(error);
        return actor;
      };
      await assert.rejects(spawn([], ["native"]), /process profiles/);
      const before = await auth("catalog", {});
      await assert.rejects(
        spawn([{ ...spec, useActiveRevision: true }]),
        /expectedRevision/,
      );
      await assert.rejects(
        spawn([
          { ...spec, expectedRevision: 2 },
          { ...spec, expectedRevision: 1 },
        ]),
        /revision conflict/,
      );
      assert.equal(
        await page.evaluate(() =>
          window.aos.entries.has("/web/factory/checked"),
        ),
        false,
      );
      assert.deepEqual((await auth("catalog", {})).bindings, before.bindings);
      const launched = await spawn([{ ...spec, expectedRevision: 2 }]);
      assert.equal(launched.address, "/web/factory/checked");
      const { bindings } = await auth("catalog", { subject: launched.id });
      assert.equal(bindings.length, 1);
      const [launchedGrant] = bindings;
      assert.equal(launchedGrant.role, role.id);
      assert.equal(launchedGrant.roleRevision, 2);
      await auth("roles.revoke", { binding: launchedGrant.id });
      assert.equal(await forward("increment", 3), "completed");
      // Simulate address reuse before any cleanup. The old policy record is
      // deliberately still present when the replacement attempts access.
      const register = () =>
        page.evaluate(() => {
          const h = window.aos;
          const path = "/web/reviewer";
          const previous = h.entries.get(path);
          if (previous) h.remove(previous, true);
          return h.register(
            path,
            {
              actorType: "reviewer",
              description: "A scoped reviewer",
              messages: {},
            },
            async () => {},
            false,
          ).actor;
        });
      const invoke = () =>
        page.evaluate(() =>
          window.aos.rpc(
            window.aos.entries.get("/web/reviewer"),
            "/web/target",
            "increment",
          ),
        );
      const original = await register();
      const local = await auth("delegate", { ...request, to: original });
      assert.equal(local.roleRevision, 1);
      await invoke();
      assert.notEqual((await register()).id, original.id);
      await assert.rejects(invoke(), /PermissionDenied/);
      await assert.rejects(
        auth("delegate", { ...request, to: original }),
        /ActorGone/,
      );
      await auth("revoke-delegation", { binding: local.id });

      // Delay a real peer description until after parent revocation. An
      // outstanding verification cannot block _auth or authorize a stale write.
      await page
        .evaluate(async (request) => {
          const h = window.aos;
          const rpc = h.rpc.bind(h);
          let release, observed;
          const barrier = new Promise((resolve) => {
            release = resolve;
          });
          const ready = new Promise((resolve) => {
            observed = resolve;
          });
          h.rpc = async (...args) => {
            const value = await rpc(...args);
            if (args[0] === h.auth && args[2] === "registry.describe") {
              observed();
              await barrier;
            }
            return value;
          };
          const inflight = h
            .call("/web/_auth", "auth.delegate", request)
            .then(() => "created", String);
          try {
            await Promise.race([
              ready,
              inflight.then((result) => {
                throw Error(result);
              }),
            ]);
            await h.call("/web/_auth", "auth.roles.revoke", {
              binding: request.binding,
            });
          } finally {
            h.rpc = rpc;
            release();
          }
          return inflight;
        }, request)
        .then((result) => assert.match(result, /PermissionDenied/));
      assert.match(await forward("increment", 4), /PermissionDenied/);

      // Warm a cross-host delivery token and narrow its parent. The child
      // remains pinned to v1, but its effective rights follow the branch.
      await auth("roles.activate", {
        role: role.id,
        revision: 1,
        expectedActiveRevision: 2,
      });
      const fresh = await auth("roles.assign", {
        ...spec,
        subject: browserIdentity.id,
        expectedRevision: 1,
        delegable: true,
      });
      const worker = await auth("delegate", {
        ...request,
        binding: fresh.id,
        actions: ["increment", "hold"],
      });
      assert.equal(await forward("increment", 5), "completed");
      await auth("roles.activate", {
        role: role.id,
        revision: 2,
        expectedActiveRevision: 1,
      });
      await auth("roles.migrate", {
        binding: fresh.id,
        revision: 2,
        expectedRevision: 1,
      });
      assert.match(await forward("increment", 6), /PermissionDenied/);
      const rows = await auth("roles", {
        subject: nativeSource.id,
        resource: resource.id,
      });
      assert.deepEqual(rows.find((r) => r.id === worker.id).effectiveActions, [
        "hold",
      ]);
      const selected = { role: role.id, revision: 2 };
      const preview = () => auth("roles.preview-invalidation", selected);
      const impact = await preview();
      assert.equal(impact.total, 2);
      assert.equal(
        impact.affected.find((b) => b.id === worker.id).parent,
        fresh.id,
      );
      assert.equal(impact.clearsDefault, true);
      await assert.rejects(
        auth("roles.invalidate", selected),
        /expectedPolicyVersion/,
      );
      await auth("roles.revoke", { binding: fresh.id });
      await assert.rejects(
        auth("roles.invalidate", {
          ...selected,
          expectedPolicyVersion: impact.policyVersion,
        }),
        /policy changed/,
      );
      const current = await auth("roles.assign", {
        subject: nativeSource.id,
        role: role.id,
        scope: parent.scope,
        expectedRevision: 2,
      });
      assert.equal(current.roleRevision, 2);
      assert.equal(await forward("hold", 7), "completed");
      await assert.rejects(
        auth("roles.migrate", {
          binding: current.id,
          expectedRevision: 2,
          revision: 1,
        }),
        /expansion/,
      );
      const final = await preview();
      assert.deepEqual(
        final.affected.map((b) => b.id),
        [current.id],
      );
      await auth("roles.invalidate", {
        ...selected,
        expectedPolicyVersion: final.policyVersion,
      });
      assert.match(await forward("hold", 8), /PermissionDenied/);
      const catalog = await auth("catalog", { subject: nativeSource.id });
      const invalid = catalog.roles.find((r) => r.id === role.id);
      assert.equal(invalid.activeRevision, null);
      assert.deepEqual(invalid.invalidatedRevisions, [2]);
      await assert.rejects(
        auth("roles.activate", { role: role.id, revision: 2 }),
        /invalidated/,
      );
    },
  );
});

test("remote observation grants only the requested signal and revocation stops a cached callback", {
  timeout: 120000,
}, async () => {
  await withTokenHosts(async ({ page, nativeCall, nativeSource }) => {
    const ref = { ...nativeSource, address: "/native/source" };
    const subject = await page.evaluate(async (ref) => {
      const h = window.aos;
      window.notices = [];
      const w = h.register(
        "/web/consumer",
        {
          actorType: "consumer",
          description: "Metrics observer",
          messages: {},
        },
        (e) => window.notices.push(e.message.payload),
        true,
      );
      await h.rpc(w, ref, "health");
      return w.actor.id;
    }, ref);
    const auth = (type, payload) =>
      nativeCall("/js/_auth", "auth." + type, payload);
    for (const binding of (await auth("catalog", { subject })).bindings)
      await auth("roles.revoke", { binding: binding.id });
    const {
      authorization: { resource },
    } = await nativeCall("/js/_registry", "registry.describe", {
      address: "/js/source",
    });
    const role = await auth("roles.publish", {
      name: "observer-metrics",
      expectedRevision: 0,
      permissions: [
        { resourceType: resource.resourceType, action: "_observe.metrics" },
      ],
    });
    await auth("roles.activate", { role: role.id, revision: 1 });
    const binding = await auth("roles.assign", {
      role: role.id,
      expectedRevision: 1,
      subject,
      scope: { kind: "resource", id: resource.id, descendants: false },
    });
    const call = (type, payload = {}) =>
      page.evaluate(
        ({ ref, type, payload }) =>
          window.aos.rpc(
            window.aos.entries.get("/web/consumer"),
            ref,
            type,
            payload,
          ),
        { ref, type, payload },
      );
    for (const type of [
      "_observe.state",
      "_observe.traces",
      "_observe.logs",
      "_observe.activity",
      "increment",
    ])
      await assert.rejects(call(type), /PermissionDenied/);
    const { watch } = await call("_observe.metrics");
    await nativeCall("/js/source", "increment");
    await page.waitForFunction(
      () =>
        window.notices.some(
          (p) => p.record?.operations?.increment?.returned === 1,
        ),
      undefined,
      { timeout: 5000 },
    );
    await auth("roles.revoke", { binding: binding.id });
    await until(
      () => nativeCall("/js/source", "get-state"),
      (view) => view.observation.observers === 0,
    );
    await nativeCall("/js/source", "increment");
    await assert.rejects(call("_observe.metrics"), /PermissionDenied/);
    await call("_unobserve", { watch });
    const notices = await page.evaluate(() => window.notices);
    assert.ok(
      notices.every(
        (p) =>
          p.watch === watch &&
          p.signal === "metrics" &&
          !(p.record.operations?.increment?.returned >= 2),
      ),
    );
  });
});

test("returning capacity repairs the last mounted state change without another publication", {
  timeout: 120000,
}, async () => {
  await withTokenHosts(async ({ page, nativeCall, nativeSource }) => {
    const source = { ...nativeSource, address: "/native/source" };
    const result = await page.evaluate(async (ref) => {
      const h = window.aos;
      const hold = new Promise((r) => (window.freeInbox = r));
      window.notices = [];
      const w = h.register(
        "/web/slow",
        {
          actorType: "consumer",
          description: "A blocked observer",
          messages: {
            pause: {
              directions: ["incoming"],
              description: "Hold",
              schema: { type: "object" },
            },
          },
        },
        async (e) => {
          if (e.message.type === "pause") await hold;
          else window.notices.push(e.message.payload.record);
        },
        true,
      );
      const opened = await h.rpc(w, ref, "_observe.state");
      try {
        for (;;) await h.route(h.envelope(h.driver, w.actor, "pause", {}));
      } catch (error) {
        if (!String(error).includes("inbox full")) throw error;
      }
      const { metrics } = await h.rpc(h.driver, w.actor, "_observe.metrics");
      return { watch: opened.watch, full: metrics.inboxFull };
    }, source);
    assert.equal(result.full, true);
    await nativeCall("/js/source", "increment");
    const after = await until(
      () => nativeCall("/js/source", "get-state"),
      (s) => s.observation.dropped.state >= 1,
    );
    await page.evaluate(() => window.freeInbox());
    await page.waitForFunction(
      () => window.notices.some((r) => r.type === "state.resync"),
      undefined,
      { timeout: 5000 },
    );
    assert.equal(
      await page.evaluate(() => window.notices.at(-1).revision),
      after.revision,
    );
    assert.equal((await nativeCall("/js/source", "get-state")).state.count, 1);
  });
});
