import type { JsonRpc } from "@aos/process";

export async function initialize(rpc: JsonRpc) {
  await rpc.request("initialize", {
    clientInfo: { name: "aos", version: "1.0" },
  });
  await rpc.process.write({
    jsonrpc: "2.0",
    method: "initialized",
    params: {},
  });
}
