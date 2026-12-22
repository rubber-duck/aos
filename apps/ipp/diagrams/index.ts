import { type Context, defineActor, message } from "@aos";
import * as contract from "@ipp/sdk";
import { type IppClient, IppHostClient, PortTransport } from "@ipp/sdk";
import { contribute, type Widget } from "@ipp/shell";
import { openSubgrid } from "@ipp/subgrid";
import {
  parseMermaid,
  type Flowchart,
  createGraphScene,
  graphCenter,
  graphView,
  spatialView,
  type GraphOptions,
} from "@ipp/graph";
import { linkControls, linkIndex } from "./links";
import { sample } from "./sample";

declare const ippEndpoint: { port: MessagePort; connection: bigint };
const frame: GraphOptions = { id: "board", size: [22, 10, 16] };
const center = graphCenter(frame);
const shelf = { width: frame.size[0], depth: frame.size[2] };

let host: IppHostClient;
let area: Awaited<ReturnType<typeof openSubgrid<IppClient>>>;
let scene: Awaited<ReturnType<typeof createGraphScene>>;
let graph = parseMermaid(sample);
let spatial = true;
let focus = "Inference";
let connections: ReturnType<typeof graphView>["connections"] = [];
let connection: number | undefined;
let font: string;
let issue = "";

async function controls(ctx: Context) {
  const count = (n: number, name: string) =>
    n === 1 ? "1 " + name : n + " " + name + "s";
  const widgets: Widget[] = [
    {
      anchor: "top-left",
      items: [
        {
          text: "3D",
          action: "spatial",
          tone: spatial ? "selected" : "normal",
        },
        { text: "Flat", action: "flat", tone: spatial ? "normal" : "selected" },
        { text: "Sample", action: "sample" },
        {
          text: `${count(graph.nodes.length, "node")} / ${count(graph.edges.length, "link")}`,
          tone: "accent",
        },
      ],
    },
    {
      anchor: "bottom-center",
      layout: "input",
      input: {
        key: "mermaid",
        submit: "draw",
        label: "Draw diagram",
        maxLength: 8192, // Shell input field capacity
        placeholder: "Paste a Mermaid flowchart and press Enter",
        mode: "send",
      },
    },
  ];
  if (connections.length)
    widgets.push(linkControls(graph, connections, focus, connection));
  const status =
    issue || (graph.warnings ? "Styles or directions skipped" : "");
  if (status)
    widgets.push({
      anchor: "top-center",
      items: [{ text: status.slice(0, 32), tone: "amber" }],
    });
  await contribute(ctx, area.address, widgets, [
    {
      id: "spatial",
      label: "Spatial",
      target: center,
      ...spatialView,
      width: 23,
      height: 13.7,
    },
    {
      id: "plan",
      label: "Top",
      target: [center[0], 3, center[2]],
      yaw: 0,
      pitch: 70,
      width: 23,
      height: 19,
    },
    {
      id: "front",
      label: "Front",
      target: center,
      yaw: 0,
      pitch: 6,
      width: 23,
      height: 15,
    },
  ]);
}

async function show(
  next: Flowchart,
  raised: boolean,
  selected = focus,
  index?: number,
) {
  const prepared = graphView(next, {
    ...frame,
    mode: raised ? "spatial" : "flat",
    focus: selected,
    connection: index,
  });
  await scene.render(font, [prepared]);
  connection = index;
  connections = prepared.connections;
  focus = selected;
  graph = next;
  spatial = raised;
}

export default defineActor({
  description: {
    actorType: "diagrams",
    description: "View Mermaid flowcharts in a spatial IPP scene",
    messages: {
      "app.layout": message(["incoming"], "Supply the shelf font"),
      "app.input": message(["incoming"], "Submit a Mermaid flowchart"),
      "app.press": message(
        ["incoming"],
        "Focus a projected node and its connections",
      ),
      "app.overlay": message(
        ["incoming"],
        "Choose a layout or restore the sample",
      ),
      "app.drawn": message(
        ["outgoing"],
        "Applied the requested diagram controls",
      ),
    },
  },
  initialState: {},
  async start(ctx) {
    host = await IppHostClient.connectTransport(
      new PortTransport(ippEndpoint.port, ippEndpoint.connection),
    );
    area = await openSubgrid(ctx, host, String(ctx.options.manager), {
      ...shelf,
      // Bias placement toward the viewer so upright panels like Chat
      // land behind the graph when the preferred cells are occupied.
      x: -shelf.width / 2,
      z: -3,
      allowFallback: true,
      title: "Diagrams",
      elevation: 0.25,
      color: "#204958",
    });
    scene = await createGraphScene(area.world, contract, host);
  },
  async receive(request, ctx) {
    const { type, payload } = request.message;
    let submitted = false;
    if (type === "app.layout") {
      if (font !== String(payload.font)) {
        font = String(payload.font);
        await show(graph, spatial);
      }
    } else if (type === "app.press" && font) {
      const hit = scene.pick(payload.action);
      if (!hit) throw Error("Stale node");
      await show(graph, spatial, hit.nodeId === focus ? "" : hit.nodeId);
    } else if (!font || payload.instance !== area.address)
      throw Error("Stale diagram input");
    else if (
      type === "app.input" &&
      payload.key === "mermaid" &&
      payload.action === "draw" &&
      typeof payload.text === "string"
    ) {
      let next: Flowchart | undefined;
      try {
        next = parseMermaid(payload.text);
      } catch (error) {
        issue = error instanceof Error ? error.message : "Invalid diagram";
      }
      if (next) {
        await show(next, spatial, "");
        issue = "";
        submitted = true;
      }
    } else if (
      type === "app.overlay" &&
      payload.anchor === "top-right" &&
      connections.length
    ) {
      await show(
        graph,
        spatial,
        focus,
        linkIndex(String(payload.action), connections.length, connection),
      );
    } else if (type === "app.overlay" && payload.anchor === "top-left") {
      if (payload.action === "sample") {
        await show(parseMermaid(sample), true, "Inference");
        issue = "";
      } else if (payload.action === "spatial" || payload.action === "flat") {
        await show(graph, payload.action === "spatial");
      } else throw Error("Unknown layout");
    } else throw Error("Unknown diagram control");
    await controls(ctx);
    await ctx.reply(request, "app.drawn", {
      submitted,
      surface: {
        address: area.address,
        x: 0,
        y: 0,
        z: center[2],
        width: shelf.width,
        height: center[1] * 2,
        volumes: scene.volumes,
      },
    });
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
