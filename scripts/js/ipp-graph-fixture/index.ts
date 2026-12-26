import { defineActor, message, type ObjectValue } from "@aos";
import { createGraphScene, type Graph, graphView } from "@ipp/graph";
import * as contract from "@ipp/sdk";
import { type IppClient, IppHostClient, PortTransport } from "@ipp/sdk";
import { openArea } from "@ipp/area";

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
    render(layout: ObjectValue): Promise<{ planes: ObjectValue[] }>;
    close(): Promise<void>;
  }>;
};

let host: IppHostClient;
let area: Awaited<ReturnType<typeof openArea<IppClient>>>;
let pane: Awaited<ReturnType<typeof ippGrid.createWindow>>;
let scene: Awaited<ReturnType<typeof createGraphScene>>;
let font: string;

const pools = [
  { id: "east", name: "East", x: 10 },
  { id: "west", name: "West", x: 19 },
];
function jobs(pool: string): Graph {
  return {
    nodes: [
      { id: "worker", label: "Worker" },
      { id: "queue", label: pool + " queue" },
    ],
    edges: [{ source: "queue", target: "worker" }],
  };
}

type State = {
  selection: { viewId: string; nodeId: string } | null;
  compare: boolean;
};
export default defineActor<State>({
  description: {
    actorType: "graph-panel",
    description: "Compare two worker pools",
    messages: {
      "app.layout": message(["incoming"], "Set viewport"),
      "app.press": message(
        ["incoming"],
        "Select a worker or toggle the comparison",
      ),
      "app.drawn": message(["outgoing"], "Rendered panel and graphs"),
    },
  },
  initialState: { selection: null, compare: true },
  async start(ctx) {
    host = await IppHostClient.connectTransport(
      new PortTransport(ippEndpoint.port, ippEndpoint.connection),
    );
    area = await openArea<IppClient>(ctx, host, String(ctx.options.manager), {
      width: 28,
      depth: 8,
      elevation: 0.25,
      title: "Jobs",
    });
    scene = await createGraphScene(
      area.world,
      contract,
      host,
      ctx.options.reducedMotion === true,
    );
  },
  async receive(request, ctx) {
    const { type, payload } = request.message;
    if (type === "app.layout") {
      font = String(payload.font);
      pane ??= await ippGrid.createWindow(
        host,
        area.world,
        contract,
        font,
        true,
        String(payload.icons),
      );
    } else if (type === "app.press" && payload.action === "compare") {
      await ctx.update((s) => {
        s.compare = !s.compare;
        if (!s.compare && s.selection?.viewId === "east") s.selection = null;
      });
    } else if (type === "app.press") {
      const hit = scene.pick(payload.action);
      if (!hit) throw Error("Unknown graph target");
      await ctx.update((s) => {
        s.selection = { viewId: hit.viewId, nodeId: hit.nodeId };
      });
    } else throw Error("Unknown action");
    const { compare, selection } = ctx.state;
    const views = pools
      .filter((p) => compare || p.id === "west")
      .map(({ id, name, x }) =>
        graphView(jobs(name), {
          id,
          origin: [x, 0, 0],
          size: [8, 6, 8],
          focus: selection?.viewId === id ? selection.nodeId : undefined,
        }),
      );
    await scene.render(font, views);
    const button = { x: 24, y: 260, width: 432, height: 68 };
    const { ink } = ippGrid;
    const pool = pools.find((p) => p.id === selection?.viewId);
    const worker = selection?.nodeId === "worker";
    const { planes } = await pane.render({
      height: 6,
      parts: [
        {
          x: 0,
          y: 0,
          width: 480,
          height: 360,
          layer: 0,
          color: ink.page,
          finish: "page",
        },
        {
          x: 24,
          y: 24,
          label: "Worker pools",
          size: 28,
          color: ink.accent,
          layer: 2,
        },
        { x: 24, y: 78, width: 432, height: 1, color: ink.line, layer: 2 },
        {
          x: 24,
          y: 113,
          label: pool
            ? pool.name + (worker ? " worker" : " queue")
            : "Select a node",
          size: 30,
          color: pool ? ink.amber : ink.text,
          layer: 2,
        },
        {
          x: 24,
          y: 172,
          label: pool
            ? worker
              ? "Receives queued jobs"
              : "Sends jobs to the worker"
            : "Click a queue or worker",
          size: 20,
          color: ink.neutral,
          layer: 2,
        },
        { ...button, layer: 2, finish: "key", color: ink.surface },
        {
          x: 40,
          y: 280,
          label: compare ? "Hide East pool" : "Show East pool",
          size: 20,
          color: ink.accent,
          layer: 3,
        },
      ],
      controls: [{ ...button, action: "compare" }],
    });
    await ctx.reply(request, "app.drawn", {
      surface: {
        address: area.address,
        x: 0,
        y: 0,
        z: 4,
        width: 28,
        height: 6,
        planes,
        volumes: scene.volumes,
      },
    });
  },
  async stop(ctx) {
    try {
      await Promise.all([scene?.close(), pane?.close()]);
    } finally {
      try {
        await area?.close(ctx);
      } finally {
        await host?.close();
      }
    }
  },
});
