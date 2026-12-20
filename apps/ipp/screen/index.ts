import { message, type ObjectValue } from "@aos";
import { ActorSocketTransport, defineWorldActor } from "@ipp";
import {
  CanvasBox,
  CanvasStyle,
  CanvasText,
  type Command,
  Entity,
  type IppClient,
  IppHostClient,
  PortTransport,
} from "@ipp/sdk";
import { initial, paint, press } from "./screen";
import type { Drawing } from "./drawing";

type Target = {
  x: number;
  y: number;
  width: number;
  height: number;
  action: string;
};
type Model = typeof initial & ObjectValue;
let size: { width: number; height: number; font: string } | undefined;
let controls: Target[] = [];
let previous: string[] = [];
let generation = 0;

// The presentation owner supplies a private endpoint before actor startup.
// Neither ports nor frame buffers enter the JSON message protocol.
declare const ippEndpoint: { port: MessagePort; connection: bigint };

async function draw(world: IppClient, model: Model) {
  if (!size) throw new Error("Screen has no viewport");
  const { width, height, font } = size;

  // Scale the design as a unit on shorter displays, including hit regions.
  const scale =
    width / height >= 1.08
      ? Math.min(width / 810, height / 680)
      : Math.min(width / 380, height / 800);
  const next: string[] = [];
  const hits: Target[] = [];
  const commands: Command[] = previous.map((name) =>
    Entity.delete(Entity.symbol(name)),
  );
  generation++;
  const element = (x: number, y: number, color: string) => {
    if (!/^#[a-f0-9]{6}$/i.test(color)) throw Error("Invalid screen color");
    if (next.length >= 120) throw Error("Screen shape budget exceeded");
    const id = next.length + 1;
    const name = `paint-${generation}-${id}`;
    next.push(name);
    const ref = Entity.alias(id);
    // IPP CanvasStyle expects linear RGB, drawing colors are sRGB.
    const channel = (offset: number) => {
      const c = Number.parseInt(color.slice(offset, offset + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    commands.push(
      Entity.create(id, { symbolicId: name }),
      CanvasStyle.insert(ref, {
        x,
        y,
        red: channel(1),
        green: channel(3),
        blue: channel(5),
      }),
    );
    return ref;
  };
  const drawing: Drawing = {
    box(x, y, w, h, color, radius = 0, action) {
      if (w <= 0 || h <= 0) return;
      x *= scale;
      y *= scale;
      w *= scale;
      h *= scale;
      radius *= scale;
      commands.push(
        CanvasBox.insert(element(x, y, color), {
          width: w,
          height: h,
          radius_x: radius,
          radius_y: radius,
        }),
      );
      if (action) hits.push({ x, y, width: w, height: h, action });
    },
    text(x, y, text, fontSize, color) {
      commands.push(
        CanvasText.insert(element(x * scale, y * scale, color), {
          text,
          source: font,
          font_size: fontSize * scale,
        }),
      );
    },
  };
  paint(drawing, model, width / scale, height / scale);
  const result = await world.batch(commands);
  if (!result.ok) throw Error(`Screen draw failed: ${result.error.reason}`);

  previous = next;
  controls = hits;
}

export default defineWorldActor<Model, IppClient>({
  description: {
    actorType: "ipp-screen",
    description: "Standalone IPP canvas",
    messages: {
      "screen.layout": message(["incoming"], "Set logical viewport and font"),
      "screen.press": message(["incoming"], "Activate a control"),
      "screen.drawn": message(["outgoing"], "Applied layout and model"),
    },
  },
  initialState: initial,
  async transport(ctx) {
    if (ctx.options.platform === "browser")
      return new PortTransport(ippEndpoint.port, ippEndpoint.connection);
    return ActorSocketTransport.open(
      ctx,
      "/local/os/websocket",
      String(ctx.options.url),
    );
  },
  connect: (transport) => IppHostClient.connectTransport(transport),
  create: {
    selectedSystems: ["ipp.animation", "ipp.asset-dependencies", "ipp.canvas"],
    canvas: { extent: [960, 680], unitsPerMetre: 96 },
  },
  async mount(s) {
    // Restore only the logical choice. World IDs belong to the old renderer.
    const selected = s.ctx.options.selection;
    if (selected === undefined) return;
    if (
      typeof selected !== "number" ||
      !Number.isInteger(selected) ||
      selected < 0 ||
      selected > 2
    )
      throw Error("Invalid saved color selection");
    await s.update((model) => {
      model.selected = selected;
    });
  },
  async receive(request, s) {
    const { type, payload: p } = request.message;
    if (type === "screen.layout") {
      const width = Number(p.width),
        height = Number(p.height);
      if (
        !(width > 0 && height > 0 && Number.isFinite(width + height)) ||
        typeof p.font !== "string"
      )
        throw Error("Invalid layout");
      size = { width, height, font: p.font };
      await draw(s.world, s.model);
    } else if (type === "screen.press") {
      const x = Number(p.x),
        y = Number(p.y);
      const target = controls
        .slice()
        .reverse()
        .find(
          (c) =>
            x >= c.x && y >= c.y && x <= c.x + c.width && y <= c.y + c.height,
        );
      if (target) {
        await s.update((model) => press(model, target.action));
        await draw(s.world, s.model);
      }
    } else throw Error("Unsupported screen command");
    await s.ctx.reply(request, "screen.drawn", {
      controls,
      model: s.model,
      generation,
      panel: "screen",
      grid: null,
      subgrids: [],
      camera: null,
      voice: "off",
    });
  },
});
