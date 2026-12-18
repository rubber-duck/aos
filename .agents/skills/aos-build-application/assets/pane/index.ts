import {
  type Context,
  defineActor,
  message,
  type ObjectValue,
  type ResourceRef,
} from "@aos";
import * as contract from "@ipp/sdk";
import { type IppClient, IppHostClient, PortTransport } from "@ipp/sdk";
import { openSubgrid } from "@ipp/subgrid";
import { windowHeader } from "@ipp/window";

declare const ippEndpoint: { port: MessagePort; connection: bigint };
declare const ippGrid: {
  ink: Record<string, number[]>;
  createWindow(
    host: IppHostClient,
    world: IppClient,
    sdk: typeof contract,
    font: string,
    reduced: boolean,
    icons: string,
  ): Promise<{
    render(
      layout: ReturnType<typeof layoutFor>,
    ): Promise<{ planes: ObjectValue[] }>;
    close(): Promise<void>;
  }>;
};

let host: IppHostClient;
let area: Awaited<ReturnType<typeof openSubgrid<IppClient>>>;
let pane: Awaited<ReturnType<typeof ippGrid.createWindow>> | undefined;
let compact = false;

function layoutFor(count: number) {
  // The pane is 8 cells across. Paint and hit rectangles use 60 units per cell.
  const width = 480,
    height = compact ? 12 : 6;
  const ink = ippGrid.ink;
  const parts: ObjectValue[] = [
    {
      x: 0,
      y: 0,
      width,
      height: height * 60,
      layer: 0,
      color: ink.page,
      finish: "page",
    },
  ];
  const controls: ObjectValue[] = [];
  const content = windowHeader(
    { parts, controls, ink, width, height: height * 60, compact },
    { title: "Tally" },
  );
  const y = content.y + content.height * 0.22;
  const size = compact ? 26 : 18;
  parts.push(
    { x: 28, y, label: "Completed jobs", size, color: ink.neutral, layer: 3 },
    {
      x: 24,
      y: y + size + 8,
      label: String(count),
      size: size * 2,
      color: ink.accent,
      layer: 3,
      bold: true,
    },
  );
  const button = {
    x: 24,
    y: height * 60 - (compact ? 104 : 72),
    width: width - 48,
    height: compact ? 76 : 48,
  };
  parts.push(
    { ...button, layer: 2, color: ink.surface, finish: "key" },
    {
      x: button.x + 16,
      y: button.y + (button.height - size * 1.1) / 2,
      label: "+  Mark complete",
      size,
      color: ink.accent,
      layer: 3,
    },
  );
  controls.push({ ...button, action: "increment" });
  return { parts, controls, height };
}

async function mount(ctx: Context) {
  if (area) return;
  if (
    ctx.options.managerResource &&
    !(await ctx.auth.self.can(
      "world.allocate",
      ctx.options.managerResource as unknown as ResourceRef,
    ))
  )
    return;

  host = await IppHostClient.connectTransport(
    new PortTransport(ippEndpoint.port, ippEndpoint.connection),
  );
  area = await openSubgrid(ctx, host, String(ctx.options.manager), {
    title: "Tally",
    width: 10,
    depth: 3,
    elevation: 1.25,
  });
}

export default defineActor<{ count: number }>({
  description: {
    actorType: "tally-panel",
    description: "Count completed jobs in this window",
    messages: {
      "access.changed": message(
        ["incoming"],
        "Check live permissions after an access decision",
      ),
      "access.checked": message(["outgoing"], "Permissions checked"),
      "app.layout": message(["incoming"], "Layout for this viewport"),
      "app.press": message(["incoming"], "Activate a local control"),
      "app.drawn": message(["outgoing"], "Updated surface and hit regions"),
    },
  },
  initialState: { count: 0 },
  async start(ctx) {
    if (ctx.options.managerResource) {
      await ctx.call(String(ctx.options.access), "access.request", {
        role: "allocate-world",
        purpose: "Show the Tally window on a new shelf.",
        reason: "Give you a counter you can operate in this world.",
      });
      return;
    }
    await mount(ctx);
  },
  async receive(request, ctx) {
    const { type, payload } = request.message;
    if (type === "access.changed") {
      await mount(ctx);
      await ctx.reply(request, "access.checked", {});
      return;
    }
    if (type === "app.layout") {
      compact = Number(payload.width) < 680;
      pane ??= await ippGrid.createWindow(
        host,
        area.world,
        contract,
        String(payload.font),
        ctx.options.reducedMotion === true,
        String(payload.icons),
      );
    } else if (type === "app.press" && pane && payload.action === "increment") {
      await ctx.update((state) => {
        state.count++;
      });
    } else throw Error("Unknown control or missing layout");
    const layout = layoutFor(ctx.state.count);
    const { planes } = await pane.render(layout);
    await ctx.reply(request, "app.drawn", {
      surface: {
        address: area.address,
        x: 1,
        y: 0,
        z: 2,
        width: 8,
        height: layout.height,
        planes,
      },
    });
  },
  async stop(ctx) {
    try {
      await pane?.close();
    } finally {
      try {
        await area?.close(ctx);
      } finally {
        await host?.close();
      }
    }
  },
});
