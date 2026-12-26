import { defineActor, message, type ObjectValue } from "@aos";
import { drawElements, type Element, graphElement } from "@aos/semantic-ipp";
import { createGraphScene } from "@ipp/graph";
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
    render(layout: object): Promise<{ planes: ObjectValue[] }>;
    touch(at: ObjectValue): void;
    close(): Promise<void>;
  }>;
};

// The annotations are ordinary Mermaid comments. They put the stores in a row
// of their own, behind the services that use them.
const pipeline = `flowchart LR
  subgraph services [Services]
    Gateway --> Parser
    Parser --> Indexer
  end
  Archive[(Archive)]
  Events[(events-db)]
  Parser --> Events
  Indexer --> Archive
  %% @layer stores "Stores": Archive, Events
  %% @rows stores | services
  %% @order Events, Archive
`;

let host: IppHostClient;
let area: Awaited<ReturnType<typeof openArea<IppClient>>>;
let pane: Awaited<ReturnType<typeof ippGrid.createWindow>>;
let scene: Awaited<ReturnType<typeof createGraphScene>>;
let font: string;
let compact = false;

// A picture made here, from teal to amber, so the test needs no file.
const width = 120,
  tall = 18;
const rgba = new Uint8Array(width * tall * 4);
for (let i = 0; i < width * tall; i++) {
  const t = (i % width) / width;
  rgba.set([116 + 139 * t, 241 - 31 * t, 251 - 115 * t, 255], i * 4);
}
const spectrum = { width, height: tall, rgba };

type State = { focus: string | null; range: string; full: boolean };
function content({ focus, range, full }: State): Element[] {
  return [
    {
      type: "choice",
      id: "range",
      label: "Time range",
      options: [
        { id: "hour", label: "Hour" },
        { id: "day", label: "Day" },
      ],
      selected: range,
      action: "range",
    },
    {
      type: "group",
      id: "stores",
      label: "Stores",
      children: [
        {
          type: "item",
          id: "events-db",
          label: "events-db",
          kind: "database",
          status: full ? "storage 92%" : "healthy",
          attention: full,
          selected: focus === "Events",
          action: "open:Events",
        },
        {
          type: "item",
          id: "archive",
          label: "archive",
          kind: "database",
          status: "healthy",
          action: "open:Archive",
        },
      ],
    },
    { type: "progress", id: "backfill", label: "Backfill", value: 0.4 },
    {
      type: "image",
      id: "scale",
      label: "Colors from quiet to busy",
      pixels: spectrum,
    },
    { type: "button", id: "clean", label: "Free up space", action: "clean" },
  ];
}

export default defineActor<State>({
  description: {
    actorType: "semantic-panel",
    description: "Show a pipeline and the health of its stores",
    messages: {
      "app.layout": message(["incoming"], "Set viewport"),
      "app.press": message(["incoming"], "Press an element"),
      "app.touch": message(["incoming"], "Point at an element"),
      "app.drawn": message(["outgoing"], "Drawn window and graph"),
    },
  },
  initialState: { focus: null, range: "hour", full: true },
  async start(ctx) {
    host = await IppHostClient.connectTransport(
      new PortTransport(ippEndpoint.port, ippEndpoint.connection),
    );
    area = await openArea<IppClient>(ctx, host, String(ctx.options.manager), {
      width: 24,
      depth: 8,
      elevation: 0.25,
      title: "Ingest",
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
    if (type === "app.touch") {
      pane?.touch(payload);
      await scene?.touch(payload);
      await ctx.reply(request, "app.drawn", {});
      return;
    }
    const graph = () =>
      graphElement({
        id: "pipeline",
        label: "Ingest pipeline",
        graph: pipeline,
        focus: ctx.state.focus ?? undefined,
        origin: [10, 0, 0],
        size: [13, 6.5, 8],
      });
    if (type === "app.layout") {
      font = String(payload.font);
      compact = Number(payload.width) < 680;
      pane ??= await ippGrid.createWindow(
        host,
        area.world,
        contract,
        font,
        true,
        String(payload.icons),
      );
    } else if (type === "app.press") {
      const action = String(payload.action);
      const node = graph().pressed(scene.pick(action));
      await ctx.update((state) => {
        if (node) state.focus = node;
        else if (action.startsWith("open:")) state.focus = action.slice(5);
        else if (action.startsWith("range:")) state.range = action.slice(6);
        else if (action === "clean") state.full = false;
        else throw Error("Unknown action");
      });
    } else throw Error("Unsupported message");
    const { view, node } = graph();
    await scene.render(font, [view]);
    const { ink } = ippGrid;
    const height = compact ? 12 : 6;
    const surface = {
      parts: [
        {
          x: 0,
          y: 0,
          width: 480,
          height: height * 60,
          layer: 0,
          color: ink.page,
          finish: "page",
        },
      ] as ObjectValue[],
      controls: [] as ObjectValue[],
      ink,
      width: 480,
      height: height * 60,
      compact,
    };
    const body = windowHeader(surface, { title: "Ingest" });
    const { elements } = drawElements(
      surface,
      { x: 20, y: body.y + 12, width: 440, height: body.height - 24 },
      content(ctx.state),
    );
    const { planes } = await pane.render({ ...surface, elements, height });
    await ctx.reply(request, "app.drawn", {
      surface: {
        address: area.address,
        x: 0,
        y: 0,
        z: 4,
        width: 24,
        height: 6.5,
        touch: true,
        planes,
        volumes: scene.volumes,
        elements: [node],
      } as unknown as ObjectValue,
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
