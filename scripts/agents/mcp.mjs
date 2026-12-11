// The provider CLI starts this stdio MCP server inside its private namespace.
import { createConnection } from "node:net";
const socket = createConnection("/tmp/aos-agent-mcp.sock");
socket.on("error", () => process.exit(1));
process.stdin.pipe(socket).pipe(process.stdout);
socket.on("close", () => process.exit());
