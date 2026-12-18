import {
  type Context,
  defineActor,
  message,
  type ObjectValue,
  type ResourceRef,
} from "@aos";
import * as contract from "@ipp/sdk";
import { type IppClient, IppHostClient, PortTransport } from "@ipp/sdk";
import { contribute } from "@ipp/shell";
import { openSubgrid } from "@ipp/subgrid";

declare const ippEndpoint: { port: MessagePort; connection: bigint };
declare const ippGrid: {
  palette: Record<string, string>;
  createScene(
    world: IppClient,
    sdk: typeof contract,
    reduced: boolean,
    host: IppHostClient,
  ): Promise<{
    render(parts: ObjectValue[]): Promise<void>;
    close(): Promise<void>;
  }>;
};

let host: IppHostClient;
let area: Awaited<ReturnType<typeof openSubgrid<IppClient>>>;
let scene: Awaited<ReturnType<typeof ippGrid.createScene>>;

async function draw(ctx: Context) {
  const high = ctx.state.high;
  const color = high ? ippGrid.palette.amber : ippGrid.palette.accent;
  await scene.render([
    {
      id: "signal",
      kind: "glass",
      at: [3, 0, 2],
      size: [1, high ? 3 : 1, 1],
      color,
    },
  ]);
  if (
    ctx.options.shellResource &&
    !(await ctx.auth.self.can(
      "shell.contribute",
      ctx.options.shellResource as unknown as ResourceRef,
    ))
  )
    return;
  await contribute(
    ctx,
    area.address,
    [
      {
        anchor: "bottom-right",
        items: [{ text: high ? "Lower" : "Raise", action: "toggle" }],
      },
    ],
    [
      {
        id: "signal",
        label: "Signal",
        target: [3.5, 1.5, 2.5],
        yaw: 12,
        pitch: 20,
        width: 7,
        height: 5,
      },
    ],
  );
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
    title: "Beacon",
    width: 8,
    depth: 5,
    elevation: 1.25,
    color: ippGrid.palette.accent,
  });
  scene = await ippGrid.createScene(
    area.world,
    contract,
    Boolean(ctx.options.reducedMotion),
    host,
  );
}

export default defineActor<{ high: boolean }>({
  description: {
    actorType: "beacon",
    description: "Change the signal height from the active shelf",
    messages: {
      "access.changed": message(
        ["incoming"],
        "Check live permissions after an access decision",
      ),
      "access.checked": message(["outgoing"], "Permissions checked"),
      "app.overlay": message(["incoming"], "Handle the current Shell action"),
      "beacon.changed": message(["outgoing"], "Updated signal height"),
    },
  },
  initialState: { high: false },
  async start(ctx) {
    if (ctx.options.managerResource) {
      await ctx.call(String(ctx.options.access), "access.request", {
        role: "allocate-world",
        purpose: "Show the Beacon signal on a new shelf.",
        reason: "Render the signal in a private child world.",
      });
      await ctx.call(String(ctx.options.access), "access.request", {
        role: "shell-application",
        purpose: "Show Raise and Lower and a Signal camera shortcut.",
        reason: "Let you adjust the signal while Beacon is active.",
      });
      return;
    }
    await mount(ctx);
    await draw(ctx);
  },
  async receive(request, ctx) {
    const { type, payload } = request.message;
    if (type === "access.changed") {
      await mount(ctx);
      if (area) await draw(ctx);
      await ctx.reply(request, "access.checked", {});
      return;
    }
    if (
      type !== "app.overlay" ||
      payload.instance !== area.address ||
      payload.anchor !== "bottom-right" ||
      payload.action !== "toggle"
    )
      throw Error("Unknown or stale control");
    await ctx.update((state) => {
      state.high = !state.high;
    });
    await draw(ctx);
    await ctx.reply(request, "beacon.changed", { high: ctx.state.high });
  },
  async stop(ctx) {
    try {
      await scene?.close();
    } finally {
      try {
        await area?.close(ctx);
      } finally {
        await host?.close();
      }
    }
  },
});
