import { defineActor, message, type ObjectValue } from "@aos";
import { openSubgrid } from "@ipp/subgrid";
import {
  type IppClient,
  type Command,
  IppHostClient,
  PortTransport,
  CustomMaterial,
  DynamicProperty,
  Entity,
  MeshInstance,
  Transform,
  encodeAnimationClip,
  encodeShaderDefinition,
  f32,
  vec3,
} from "@ipp/sdk";
import * as mesh from "./meshes";
import * as shader from "./materials";
declare const ippGrid: { palette: Record<string, string> };
declare const ippEndpoint: { port: MessagePort; connection: bigint };
const materialId = CustomMaterial.id;
let host: IppHostClient;
let area: Awaited<ReturnType<typeof openSubgrid<IppClient>>>;
let live = false;
async function draw(world: IppClient, reducedMotion: boolean) {
  const upload = async (data: ArrayBuffer, kind = 1) =>
    (await world.createAsset(kind, data)).source;
  const program = (
    fragment: string,
    parameters: Record<string, "vec3" | "f32" | "vec2"> = {},
    vertex?: string,
  ) =>
    upload(
      encodeShaderDefinition({
        parameters,
        backends: { "glsl-es-300": { fragment, vertex } },
      }).buffer,
      13,
    );

  const [wave, source] = await Promise.all([
    program(shader.wave, { phase: "f32", signal: "vec3" }, shader.waveVertex),
    upload(mesh.waveform()),
  ]);
  const assistant = Entity.alias(4);
  const commands: Command[] = [
    Entity.create(4, { symbolicId: "assistant" }),
    Transform.insert(assistant, {
      x: 10,
      y: 1.25,
      z: 2,
    }),
    MeshInstance.insert(assistant, { source }),
    CustomMaterial.insert(assistant, {
      source: wave,
      alpha_mode: 2,
    }),
    DynamicProperty.set(assistant, materialId, "phase", f32(0)),
    DynamicProperty.set(assistant, materialId, "signal", vec3(0, 0, 0)),
  ];
  const result = await world.batch(commands);
  if (!result.ok) throw Error(`Room creation: ${result.error.reason}`);
  const handle = (alias: number) => {
    const entry = result.aliases.find((a) => a.alias === alias);
    if (!entry) throw Error("Missing room entity");
    return entry.id;
  };
  if (!reducedMotion) {
    const property = { component: materialId, name: "phase" };
    const clip = encodeAnimationClip({
      duration: 5,
      tracks: [
        {
          property,
          keys: [0, 1].map((t) => ({
            time: t * 5,
            value: { kind: "dynamic" as const, value: f32(t * 2 * Math.PI) },
          })),
        },
      ],
    });
    const source = await upload(clip.buffer, 10);
    const controller = await world.createAnimationController({
      drivers: [{ property, track: 0, source, target: handle(4) }],
      speed: 1,
      looping: true,
    });
    await world.controlAnimationController(controller, { action: "play" });
  }
}
export default defineActor<ObjectValue>({
  description: {
    actorType: "assistant",
    description: "Spatial waveform for the browser voice session",
    messages: {
      "app.layout": message(
        ["incoming"],
        "Locate the waveform above its shelf",
      ),
      "app.drawn": message(["outgoing"], "Waveform input surface"),
      "screen.voice": message(["incoming"], "Change voice phase"),
      "screen.level": message(
        ["incoming"],
        "Update microphone and reply levels",
      ),
      "screen.metered": message(["outgoing"], "Applied levels"),
    },
  },
  initialState: {},
  async start(ctx) {
    host = await IppHostClient.connectTransport(
      new PortTransport(ippEndpoint.port, ippEndpoint.connection),
    );
    area = await openSubgrid(ctx, host, String(ctx.options.manager), {
      x: -10,
      z: 6,
      allowFallback: true,
      width: 20,
      depth: 4,
      elevation: 0.75,
      title: "Assistant",
      color: ippGrid.palette.accent,
    });
    try {
      await draw(area.world, ctx.options.reducedMotion === true);
    } catch (error) {
      await area.close(ctx);
      await host.close();
      throw error;
    }
  },
  async receive(request, ctx) {
    const { type, payload } = request.message;
    if (type === "app.layout") {
      await ctx.reply(request, "app.drawn", {
        surface: {
          address: area.address,
          x: 0,
          y: 0,
          z: 2,
          width: 20,
          height: 2.5,
          units: 1,
          controls: [],
        },
      });
      return;
    }
    if (type === "screen.voice") live = payload.phase === "live";
    const mic = Number(payload.mic ?? 0),
      reply = Number(payload.reply ?? 0);
    if (![mic, reply].every((n) => Number.isFinite(n) && n >= 0 && n <= 1))
      throw Error("Invalid meter levels");
    const result = await area.world.batch([
      DynamicProperty.set(
        Entity.symbol("assistant"),
        materialId,
        "signal",
        vec3(
          mic,
          reply,
          live ? (ctx.options.reducedMotion === true ? 0.5 : 1) : 0,
        ),
      ),
    ]);
    if (!result.ok) throw Error("Voice waveform update failed");
    await ctx.reply(request, "screen.metered", {});
  },
  async stop(ctx) {
    try {
      await area.close(ctx);
    } finally {
      await host.close();
    }
  },
});
