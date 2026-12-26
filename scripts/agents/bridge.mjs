// Both transports terminate inside the same provider sandbox. Carry MCP
// requests on the AOS process streams alongside the CLI's protocol messages.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { createInterface } from "node:readline";

const pending = new Map();
let serial = 0;
const send = (stream, frame) => stream.write(JSON.stringify(frame) + "\n");
const output = (frame) => send(process.stdout, frame);
const server = createServer((socket) => {
  socket.on("error", () => socket.destroy());
  socket.on("close", () => {
    for (const [id, request] of pending)
      if (request.socket === socket) pending.delete(id);
  });
  createInterface({ input: socket }).on("line", (line) => {
    if (line.length > 2097152 || pending.size >= 64) return socket.destroy();
    const frame = JSON.parse(line);
    if (frame.id == null) return;
    const id = "mcp-" + ++serial;
    pending.set(id, { socket, id: frame.id });
    output({ jsonrpc: "2.0", id, method: "_aos/mcp", params: frame });
  });
});
server.maxConnections = 4;
server.listen("/tmp/aos-agent-mcp.sock");
await once(server, "listening");
const child = spawn(process.argv[2], process.argv.slice(3), {
  stdio: ["pipe", "pipe", "inherit"],
});
// Pass on what it wrote last. Something it started may keep its pipes open.
child.on("close", (code) => process.exit(code ?? 1));
child.on("exit", (code) => setTimeout(() => process.exit(code ?? 1), 1000));
child.on("error", () => process.exit(1));
createInterface({ input: child.stdout }).on("line", (line) => {
  if (line.length > 2097152) process.exit(1);
  const frame = JSON.parse(line);
  // Only the MCP transport can originate the bridge's internal request.
  if (frame.method === "_aos/mcp" || String(frame.id).startsWith("mcp-"))
    process.exit(1);
  output(frame);
});
createInterface({ input: process.stdin })
  .on("line", (line) => {
    if (line.length > 2097152) process.exit(1);
    const frame = JSON.parse(line);
    const request = pending.get(frame.id);
    if (!request) return send(child.stdin, frame);
    pending.delete(frame.id);
    send(request.socket, { ...frame, id: request.id });
  })
  .on("close", () => child.stdin.end());
