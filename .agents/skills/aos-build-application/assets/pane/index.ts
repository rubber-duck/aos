import {
  type Context,
  defineActor,
  message,
  type ObjectValue,
  type ResourceRef,
} from "@aos";
import { drawElements, type Element } from "@aos/semantic-ipp";
import * as contract from "@ipp/sdk";
import { type IppClient, IppHostClient, PortTransport } from "@ipp/sdk";
import { openArea } from "@ipp/area";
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
    touch(at: ObjectValue): void;
    close(): Promise<void>;
  }>;
};

let host: IppHostClient;
let area: Awaited<ReturnType<typeof openArea<IppClient>>>;
let pane: Awaited<ReturnType<typeof ippGrid.createWindow>> | undefined;
let compact = false;

// Say what the window contains. Each element is drawn, made pressable and
// described to the Shell, so an assistant can read it and point at it.
function content(count: number): Element[] {
  return [
    {
      type: "text",
      id: "completed",
      label: count + (count === 1 ? " completed job" : " completed jobs"),
      large: true,
      tone: "accent",
    },
    {
      type: "button",
      id: "mark",
      label: "Mark complete",
      action: "increment",
    },
  ];
}

function layoutFor(count: number) {
  // The pane is 8 cells across. Paint and hit rectangles use 60 units per cell.
  const width = 480,
    height = compact ? 12 : 6;
  const surface = {
    parts: [
      {
        x: 0,
        y: 0,
        width,
        height: height * 60,
        layer: 0,
        color: ippGrid.ink.page,
        finish: "page",
      },
    ] as ObjectValue[],
    controls: [] as ObjectValue[],
    ink: ippGrid.ink,
    width,
    height: height * 60,
    compact,
  };
  const body = windowHeader(surface, { title: "Tally" });
  const { elements } = drawElements(
    surface,
    { x: 24, y: body.y + 24, width: width - 48, height: body.height - 48 },
    content(count),
  );
  return {
    parts: surface.parts,
    controls: surface.controls,
    elements,
    height,
  };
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
  area = await openArea(ctx, host, String(ctx.options.manager), {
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
      "app.touch": message(
        ["incoming"],
        "Light up the control under the pointer",
      ),
      "app.drawn": message(["outgoing"], "Updated surface and hit regions"),
    },
  },
  initialState: { count: 0 },
  async start(ctx) {
    if (ctx.options.managerResource) {
      await ctx.call(String(ctx.options.access), "access.request", {
        role: "allocate-world",
        purpose: "Show the Tally window in a new Area.",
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
    if (type === "app.touch") {
      pane?.touch(payload);
      await ctx.reply(request, "app.drawn", {});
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
        touch: true,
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
