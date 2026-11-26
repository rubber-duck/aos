import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { test } from "node:test";
import { chromium } from "@playwright/test";
import { host, connect } from "./semantic-transport.mjs";

const source = `
import {defineActor,message,type ResourceRef} from "@aos";
let resource:ResourceRef, cancelled=false, blocked=false;
export default defineActor({description:{actorType:"token-probe",description:"Cross-host token integration fixture",messages:Object.fromEntries(["forward","hold","increment","status"].map(k=>[k,message(["incoming"],k)]).concat([["result",message(["outgoing"],"Result")]]))},initialState:{holding:false as boolean,count:0,accepted:false as boolean,outcomes:[] as string[]},
async start(ctx){resource=(await ctx.auth.identity()).resource;},
async receive(m,ctx){const p=m.message.payload;
if(m.message.type==="forward"){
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
    dependencies: { "@aos": "^1.5.0" },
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

test("JWT permissions and queued/running revocation across native and browser hosts", {
  timeout: 180000,
}, async () => {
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
        await until(
          () => admin(`${prefix}/_auth`, "auth.deliveries", { all: true }),
          (v) =>
            !v.outstanding.some(
              (d) => d.recipient.address === target && d.sender.id === subject,
            ),
        );
        if (!remote) {
          const result = await Promise.all(outcomes);
          if (mode === "future") assert.equal(result[0].value.accepted, true);
          else assert.match(result[1].error, /DeliveryCancelled/);
        }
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
  } finally {
    await page?.evaluate(() => window.aos?.close());
    await browser?.close();
    await new Promise((r) => (server ? server.close(r) : r()));
    peer?.close();
    await native?.close();
    await rm(state, { recursive: true, force: true });
  }
});
