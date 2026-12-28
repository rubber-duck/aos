import { editorDescription } from "../../runtime/typescript-editor/protocol.mjs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";

const address = "/js/module-editor";
const project = "@bench/shipping";
const version = "1.0.0";
const actor = `import { defineActor } from "@aos";
import { FramedProcess, JsonRpc, encodeText } from "@aos/process";
let rpc: JsonRpc;
export default defineActor({
  description: ${JSON.stringify(editorDescription)},
  initialState: {},
  async start(ctx) {
    rpc = new JsonRpc(await FramedProcess.open(ctx, "/js/os/process", "module-editor"));
    void rpc.pump();
    await rpc.request("initialize", {build:ctx.options.build, modules:ctx.options.modules});
  },
  async receive(req,ctx) {
    let value=await rpc.request(req.message.type, {caller:req.from.id, args:req.message.payload});
    if(req.message.type==="project.open" && value.status==="ok") value.address=ctx.address;
    const encoded=JSON.stringify(value);
    if(encodeText(encoded).length>48000) value={status:value.status, stream:await ctx.publishText(encoded)};
    await ctx.reply(req,"code.result",value);
  },
  async stop(){await rpc?.close();}
});`;

export async function openNativeProject(client, modules) {
  async function publish(name, entry, sources, dependencies) {
    await client.call("/js/_packages", "packages.publish", {
      package: {
        manifest: {
          manifestVersion: 1,
          name,
          version,
          description: name,
          exports: { ".": entry },
          dependencies,
        },
        modules: sources,
      },
    });
  }
  await publish(
    project,
    "./index.ts",
    Object.fromEntries(
      Object.entries(modules).map(([name, text]) => ["./" + name, text]),
    ),
    {},
  );
  const { build } = await client.call("/js/_packages", "packages.build", {
    name: project,
    version,
    platform: "native",
  });
  const { stream } = await client.call("/js/_packages", "packages.artifact", {
    build,
  });
  const artifact = JSON.parse(await client.stream(stream));
  assert.equal(artifact.platform, "native");
  assert.equal(artifact.id, build);
  await publish(
    "@bench/editor",
    "./index.ts",
    { "./index.ts": actor },
    { "@aos": "^2.0.0", "@aos/process": "^2.0.0" },
  );
  await client.call("/js/_packages", "packages.spawn", {
    name: "@bench/editor",
    version,
    address,
    options: { build: artifact, modules },
  });
  return { language: "typescript", factory: address, project };
}

// Read the applied draft under an independent controller identity after timing.
export async function captureNativeProject(client, output) {
  async function call(method, args = {}) {
    let value = await client.call(address, method, args);
    if (value.stream) value = JSON.parse(await client.stream(value.stream));
    assert.equal(value.status, "ok", JSON.stringify(value));
    return value;
  }
  await call("project.open", { project });
  try {
    const sources = {};
    let offset = 0;
    do {
      const page = await call("list-modules", { offset, limit: 50 });
      for (const module of page.items) {
        let pos = 0,
          code = "";
        do {
          const chunk = await call("read-module", { module, offset: pos });
          code += chunk.source;
          pos = chunk.nextOffset;
        } while (pos !== undefined);
        sources[module] = code;
      }
      offset = page.nextOffset;
    } while (offset !== undefined);
    await writeFile(
      join(output, "sources.json"),
      JSON.stringify(sources, null, 2),
    );
  } finally {
    await call("project.close");
  }
}
