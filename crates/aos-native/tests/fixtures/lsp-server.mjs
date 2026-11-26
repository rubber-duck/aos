#!/usr/bin/env node
// Supplemental protocol fixture. Real rust-analyzer has its own integration test.
import { closeSync } from "node:fs";
let buffer = Buffer.alloc(0);
let shutdown = false;
let ignoreShutdown = false;
let exitCode = 0;
function send(value) {
  const bytes = Buffer.from(JSON.stringify(value));
  process.stdout.write(`Content-Length: ${bytes.length}\r\n\r\n`);
  process.stdout.write(bytes);
}
function receive(message) {
  switch (message.method) {
    case "initialize":
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: { capabilities: { textDocumentSync: 2 } },
      });
      break;
    case "initialized":
      send({
        jsonrpc: "2.0",
        id: "server-edit",
        method: "workspace/applyEdit",
        params: { edit: { changes: {} } },
      });
      break;
    case "fixture/ignoreShutdown":
      ignoreShutdown = true;
      break;
    case "fixture/nullError":
      send({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Fixture parse error" },
      });
      break;
    case "fixture/echo":
      send({ jsonrpc: "2.0", id: message.id, result: message.params });
      break;
    case "fixture/crash":
      process.exit(17);
      break;
    case "fixture/closeStdout":
      // Node uses different stdout wrappers for an OS pipe and a socketpair.
      // Close the descriptor itself while keeping stdin/the process alive.
      closeSync(1);
      break;
    case "fixture/badExit":
      exitCode = 1;
      break;
    case "fixture/wait":
      break;
    case "$/cancelRequest":
      send({
        jsonrpc: "2.0",
        id: message.params.id,
        error: { code: -32800, message: "Request cancelled" },
      });
      break;
    case "shutdown":
      if (ignoreShutdown) break;
      shutdown = true;
      send({ jsonrpc: "2.0", id: message.id, result: null });
      break;
    case "exit":
      process.exit(shutdown ? exitCode : 1);
      break;
    default:
      if (message.id === "server-edit" && message.result?.applied === true) {
        send({ jsonrpc: "2.0", method: "fixture/replyReceived", params: {} });
      }
  }
}
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    const end = buffer.indexOf("\r\n\r\n");
    if (end < 0) break;
    const header = buffer.subarray(0, end).toString();
    const length = Number(/Content-Length: (\d+)/i.exec(header)[1]);
    if (buffer.length < end + 4 + length) break;
    const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length));
    buffer = buffer.subarray(end + 4 + length);
    receive(message);
  }
});
