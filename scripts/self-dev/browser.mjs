import { AccessDenied, authority } from "./authority.mjs";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { controller } from "./controller.mjs";
import { createWorkspace } from "./workspace.mjs";

const operations = new Set([
  "list",
  "read",
  "outline",
  "inspect",
  "diagnostics",
  "definition",
  "references",
  "preview",
  "apply",
]);
const commands = new Set([
  "activate",
  "resume",
  "restart",
  "rollback",
  "cancel",
  "build",
  "reproduce",
  "present",
]);
const types = {
  mjs: "text/javascript",
  svg: "image/svg+xml",
  css: "text/css",
  html: "text/html",
};

async function body(req) {
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 1024 * 1024) throw Error("Request too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

export async function studio({
  home = resolve("work/self-web"),
  port = 8910,
  ...options
} = {}) {
  if (!Number.isInteger(port) || port < 1024 || port > 65533)
    throw Error("Select an unprivileged port with two adjacent preview ports");
  await mkdir(join(home, "releases"), { recursive: true, mode: 0o700 });
  const policy = await authority();
  let dev, workspace;
  try {
    dev = await controller(home, port, policy.operator, options);
    workspace = await createWorkspace(dev.status().config, dev.selectedSdk);
  } catch (error) {
    await policy.close();
    throw error;
  }
  const origin = "http://127.0.0.1:" + port;
  const link = (code) => origin + "/#code=" + code;
  let writing = false;
  async function handle(req, res) {
    const { url, method, headers } = req;
    const finish = (status, value) =>
      res
        .writeHead(status, { "Content-Type": "application/json" })
        .end(JSON.stringify(value));
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader(
      "Content-Security-Policy",
      `default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'; frame-src http://127.0.0.1:${port + 1} http://127.0.0.1:${port + 2}`,
    );
    if (
      "http://" + headers.host !== origin ||
      (headers.origin && headers.origin !== origin)
    )
      return finish(403, { error: "Invalid origin" });
    if (
      method === "GET" &&
      (url === "/" || /^\/[a-z-]+\.(mjs|svg|css)$/.test(url))
    ) {
      const path = url === "/" ? "/index.html" : url;
      const module = new URL(
        path === "/bridge.mjs" ? "./bridge.mjs" : "./web" + path,
        import.meta.url,
      );
      const content = await readFile(module).catch(() => null);
      if (!content) return finish(404, { error: "Unknown resource" });
      return res
        .writeHead(200, { "Content-Type": types[path.split(".").at(-1)] })
        .end(content);
    }
    const actor = policy.authenticate(headers.authorization);
    if (!actor)
      return finish(401, {
        error: "Check the access code in the launcher terminal.",
      });
    if (url === "/events" && method === "GET") {
      await actor.require("observe");
      if (res.destroyed) return;
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      // Snapshots are complete. Coalesce intermediate updates for a slow tab.
      let waiting = false,
        latest;
      function send(state) {
        if (actor.signal.aborted) return;
        if (waiting) {
          latest = state;
          return;
        }
        waiting = !res.write(
          JSON.stringify(dev.view(actor, state, policy.links)) + "\n",
        );
      }
      res.on("drain", () => {
        waiting = false;
        if (latest) send(latest);
        latest = undefined;
      });
      const revoke = () => res.end();
      actor.signal.addEventListener("abort", revoke, { once: true });
      const unsubscribe = dev.subscribe(send);
      res.once("close", () => {
        actor.signal.removeEventListener("abort", revoke);
        unsubscribe();
      });
      return;
    }
    if (
      url !== "/call" ||
      method !== "POST" ||
      headers.origin !== origin ||
      headers["content-type"] !== "application/json"
    )
      return finish(403, { error: "Expected a same-origin command" });
    const { op, params = {} } = await body(req);
    if (!params || typeof params !== "object" || Array.isArray(params))
      throw Error("Invalid parameters");
    if (op === "access.issue") {
      const { id, code } = await policy.issue(actor, params, dev.verifyRelease);
      dev.refresh();
      return finish(200, { value: { id, url: link(code) } });
    }
    if (op === "access.revoke") {
      await policy.revoke(actor, params.id);
      dev.refresh();
      return finish(200, { value: { revoked: true } });
    }
    if (commands.has(op)) {
      return finish(200, {
        value: await dev.command(actor, op, params, () => writing),
      });
    }
    if (!operations.has(op)) throw Error("Unknown development action");
    if (op === "apply") {
      await actor.require("edit", params.project);
      if (writing || dev.status().phase === "building")
        throw Error("An edit or build is in progress");
      writing = true;
    }
    try {
      return finish(200, { value: await workspace.call(actor, op, params) });
    } finally {
      if (op === "apply") writing = false;
    }
  }
  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (res.headersSent) return res.destroy();
      res
        .writeHead(error instanceof AccessDenied ? 403 : 400, {
          "Content-Type": "application/json",
        })
        .end(JSON.stringify({ error: error.message }));
    });
  });
  async function close() {
    server.close();
    server.closeAllConnections();
    await Promise.all([dev.close(), workspace.close(), policy.close()]);
  }
  try {
    await new Promise((ok, fail) => {
      server.once("error", fail);
      server.listen(port, "127.0.0.1", ok);
    });
  } catch (error) {
    await close();
    throw error;
  }
  return { url: link(policy.code), dev, close };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { port: { type: "string", default: "8910" } },
  });
  const instance = await studio({ port: Number(values.port) });
  console.log("AOS Studio", instance.url);
  console.log(
    "Tunnel 127.0.0.1 ports",
    [0, 1, 2].map((n) => Number(values.port) + n).join(", "),
  );
  const stop = () =>
    instance.close().catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
