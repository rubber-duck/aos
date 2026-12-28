import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";

export async function browserServer() {
  const server = createServer(async (req, res) => {
    const path = resolve(`.${req.url.split("?")[0]}`);
    if (
      path.startsWith(`${process.cwd()}/runtime/browser/`) ||
      path.startsWith(`${process.cwd()}/work/browser/`) ||
      path === resolve("runtime/typescript-editor/protocol.mjs") ||
      ["screen-service", "shell", "areas", "traffic"].some(
        (name) => path === resolve(`apps/ipp/web/${name}.mjs`),
      )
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
    } else res.end("<!doctype html><body>Browser AOS</body>");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return server;
}
