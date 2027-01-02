import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { basename, dirname, resolve } from "node:path";
import { bundledWebModule } from "./web-module.mjs";

const web = resolve("apps/ipp/web");

export async function browserServer() {
  const server = createServer(async (req, res) => {
    const path = resolve(`.${req.url.split("?")[0]}`);
    if (
      path.startsWith(`${process.cwd()}/runtime/browser/`) ||
      path.startsWith(`${process.cwd()}/work/browser/`) ||
      path === resolve("runtime/typescript-editor/protocol.mjs") ||
      (dirname(path) === web && path.endsWith(".mjs"))
    ) {
      try {
        res.setHeader(
          "Content-Type",
          path.endsWith(".wasm") ? "application/wasm" : "text/javascript",
        );
        res.end(
          dirname(path) === web
            ? await bundledWebModule(basename(path))
            : await readFile(path),
        );
      } catch {
        res.writeHead(404);
        res.end();
      }
    } else res.end("<!doctype html><body>Browser AOS</body>");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return server;
}
