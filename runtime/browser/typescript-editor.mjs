import { createIsolatedWorker } from "./actor.mjs";
import { upload } from "./streams.mjs";
import { editorDescription } from "../typescript-editor/protocol.mjs";

/** Mount one host-configured shared draft. Routing/RBAC governs each incoming
 * operation, and the authenticated sender owns its aliases and preview tickets. */
export async function mountTypeScriptEditor(
  host,
  { address, build, modules, assets = "/work/browser/tsgo/" },
) {
  if (typeof build === "string") build = host.builds.get(build);
  if (build?.platform !== "browser")
    throw new Error("A pinned browser package build is required");
  const base = new URL(assets, document.baseURI);
  async function asset(name) {
    const response = await fetch(new URL(name, base));
    if (!response.ok)
      throw new Error(`Cannot load TypeScript editor asset ${name}`);
    return response;
  }
  const [source, wasm, libraries] = await Promise.all([
    asset("worker.js").then((r) => r.text()),
    asset("tsc.wasm").then((r) => r.arrayBuffer()),
    asset("libraries.json").then((r) => r.json()),
  ]);
  // Supply assets from the host. The opaque-origin worker keeps its network-denying CSP.
  const worker = await createIsolatedWorker(source);
  let pending,
    serial = 0,
    failure;
  function close(error = new Error("Editor closed")) {
    failure = error;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      pending = undefined;
    }
    worker.close();
  }
  worker.onMessage((m) => {
    if (m.kind === "failed") {
      close(new Error(m.error));
      return;
    }
    if (!pending || m.id !== pending.id) return;
    const p = pending;
    pending = undefined;
    clearTimeout(p.timer);
    if (m.error) p.reject(new Error(m.error));
    else p.resolve(m.value);
  });
  function send(data) {
    if (failure) throw failure;
    if (pending) throw new Error("Editor worker already has a pending call");
    return new Promise((resolve, reject) => {
      const id = ++serial;
      pending = {
        id,
        resolve,
        reject,
        timer:
          data.init &&
          setTimeout(() => close(new Error("Editor worker timed out")), 30000),
      };
      worker.send({ ...data, id });
    });
  }
  try {
    await send({ init: { wasm, libraries, build, modules } });
    const entry = host.register(
      address,
      editorDescription,
      async (request) => {
        const result = await send({
          caller: request.from.id,
          method: request.message.type,
          args: request.message.payload,
        });
        if (request.message.type === "project.open" && result.status === "ok")
          result.address = address;
        let reply = result;
        const encoded = new TextEncoder().encode(JSON.stringify(result));
        if (encoded.length > 48000) {
          const stream = await upload(
            host.channelCall(entry, request),
            host.packageHost,
            encoded,
          );
          reply = { status: result.status, stream };
        }
        await host.reply(entry, request, "code.result", reply);
      },
      false,
    );
    entry.closeService = () => close();
    return entry;
  } catch (e) {
    close(e);
    throw e;
  }
}
