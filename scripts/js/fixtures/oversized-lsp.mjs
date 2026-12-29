#!/usr/bin/env node
import { existsSync } from "node:fs";

let buffer = Buffer.alloc(0);
const send = (id, result) => {
  const text = JSON.stringify({ jsonrpc: "2.0", id, result });
  process.stdout.write(
    `Content-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`,
  );
};
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf("\r\n\r\n");
    if (end < 0) return;
    const size = Number(
      buffer
        .subarray(0, end)
        .toString()
        .match(/Content-Length: (\d+)/i)?.[1],
    );
    if (buffer.length < end + 4 + size) return;
    const frame = JSON.parse(buffer.subarray(end + 4, end + 4 + size));
    buffer = buffer.subarray(end + 4 + size);
    if (frame.method === "exit") process.exit(0);
    if (frame.id === undefined) continue;
    if (frame.method === "fixture.corrupt") {
      process.stdout.write("Content-Length: none\r\n\r\n");
      continue;
    }
    send(
      frame.id,
      frame.method === "initialize"
        ? {
            capabilities: {
              positionEncoding: existsSync("fail-init") ? "utf-8" : "utf-16",
              documentSymbolProvider: true,
              workspaceSymbolProvider: true,
            },
          }
        : frame.method === "fixture.oversize"
          ? "x".repeat(3 * 1024 * 1024)
          : frame.method === "shutdown"
            ? null
            : { alive: true },
    );
  }
});
