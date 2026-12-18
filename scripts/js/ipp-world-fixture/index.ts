import { defineActor, message, type Context, type ObjectValue } from "@aos";
import { contribute, notify } from "@ipp/shell";
import { openSubgrid } from "@ipp/subgrid";
import { type IppClient, IppHostClient, PortTransport } from "@ipp/sdk";
import * as contract from "@ipp/sdk";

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
let area: Awaited<ReturnType<typeof openSubgrid<IppClient>>> | undefined;
let scene: Awaited<ReturnType<typeof ippGrid.createScene>> | undefined;
let selected = false;

async function open(ctx: Context) {
  area = await openSubgrid(ctx, host, String(ctx.options.manager), {
    title: "Probe",
    x: 1,
    z: -2,
    width: 15,
    depth: 5,
    elevation: 1.25,
    color: ippGrid.palette.accent,
    connector: ippGrid.palette.accent,
  });
  scene = await ippGrid.createScene(area.world, contract, true, host);
}

async function close(ctx: Context) {
  await scene?.close();
  scene = undefined;
  await area?.close(ctx);
  area = undefined;
}

async function draw(ctx: Context) {
  if (!area || !scene) return;
  const { width, connectTo } = area.allocation;
  // A fixed contact surface for pixel tests of the glass shader.
  const color = connectTo ? ippGrid.palette.amber : ippGrid.palette.accent;
  await scene.render([
    { id: "base", kind: "pedestal", at: [5, 0, 2], size: [1, 0.25, 1], color },
    { id: "sample", kind: "glass", at: [5, 0.25, 2], size: [1, 4.5, 1], color },
  ]);
  const view = { yaw: 12, pitch: 18, height: 8 };
  await contribute(
    ctx,
    area.address,
    [
      {
        anchor: "bottom-center",
        layout: "input",
        input: {
          key: "name",
          submit: "rename",
          label: "Rename",
          placeholder: "Name this signal",
          maxLength: 30,
        },
      },
      {
        anchor: "bottom-right",
        items: [{ text: "Select", action: "select", tone: "primary" }],
      },
    ],
    [
      {
        ...view,
        id: "all",
        label: "All",
        target: [width / 2, 2.4, 2.5],
        width: width + 2,
      },
      {
        ...view,
        id: "detail",
        label: selected ? "Glass" : "Base",
        target: [5.5, selected ? 2.6 : 0, 2.5],
        width: 5,
      },
    ],
  );
}

export default defineActor<ObjectValue>({
  description: {
    actorType: "probe",
    description: "Test subgrid owner",
    messages: {
      "probe.configure": message(["incoming"], "Update placement"),
      "probe.notify": message(["incoming"], "Post a test notification"),
      "probe.close": message(["incoming"], "Release the instance"),
      "probe.open": message(["incoming"], "Reopen the instance"),
      "app.input": message(["incoming"], "Rename the sample"),
      "app.overlay": message(["incoming"], "Switch detail target"),
      "probe.result": message(["outgoing"], "Current allocation"),
    },
  },
  initialState: {},
  async start(ctx) {
    host = await IppHostClient.connectTransport(
      new PortTransport(ippEndpoint.port, ippEndpoint.connection),
    );
    await open(ctx);
    await draw(ctx);
  },
  async receive(request, ctx) {
    const { type, payload } = request.message;
    if (
      type === "app.input" &&
      area &&
      payload.instance === area.address &&
      payload.key === "name" &&
      payload.action === "rename"
    ) {
      await ctx.update((view) => {
        view.label = payload.text;
      });
      await ctx.reply(request, "probe.result", { submitted: true });
      return;
    }
    if (type === "probe.configure" && area) await area.configure(ctx, payload);
    else if (type === "probe.notify") await notify(ctx, "Ready");
    else if (type === "app.overlay" && payload.action === "select")
      selected = !selected;
    else if (type === "probe.close") await close(ctx);
    else if (type === "probe.open" && !area) await open(ctx);
    else throw Error("Unsupported probe command");
    await draw(ctx);
    await ctx.reply(request, "probe.result", {
      allocation: area?.allocation ?? null,
    });
  },
  async stop(ctx) {
    try {
      await close(ctx);
    } finally {
      await host.close();
    }
  },
});
