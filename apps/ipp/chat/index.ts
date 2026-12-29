import { type Context, defineActor, message, type ObjectValue } from "@aos";
import { contribute, type Widget, type InputField } from "@ipp/shell";
import { type FloorAnswer, type FloorWait, openArea } from "@ipp/area";
import { type IppClient, IppHostClient, PortTransport } from "@ipp/sdk";
import * as contract from "@ipp/sdk";
import { stackSize, chatLayout, type Scroll } from "./layout";
import { sessions } from "./session";
import { ChatModel, pending, type Chat, type Provider } from "./model";

declare const ippEndpoint: { port: MessagePort; connection: bigint };
declare const ippGrid: {
  palette: Record<string, string>;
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
      layout: ReturnType<typeof chatLayout>,
      beside?: ReturnType<typeof chatLayout>,
    ): Promise<{ planes: ObjectValue[]; position: number }>;
    touch(at: ObjectValue): void;
    close(): Promise<void>;
  }>;
};
let host: IppHostClient;
let area: Awaited<ReturnType<typeof openArea<IppClient>>>;
let pane: Awaited<ReturnType<typeof ippGrid.createWindow>> | undefined;
let height = 6;
let state: ChatModel;

let session: ReturnType<typeof sessions>;
let compact = false;
// What waits for the user outside of this window, by the path of its agent, and
// how the user answered what does not wait any more.
let asks: { id: string; agent: string }[] = [];
const answers = new Map<string, FloorAnswer>();

const units = 60;
// The panel stands on the floor from this cell on, in front of this row.
const panel = { x: 1, z: 2 };
/** What waits in the open chat, with the tile of the front row before it. */
function waits({ controls }: ReturnType<typeof chatLayout>): FloorWait[] {
  const { active, holds } = state;
  if (!active) return [];
  const row = panel.z;
  const path = `${active.provider}/${active.id}`;
  const held = controls.find((c) => c.action === holds);
  return [
    ...(held
      ? [
          {
            id: `queue:${active.id}`,
            column:
              panel.x +
              Math.floor((Number(held.x) + Number(held.width) / 2) / units),
            row,
          },
        ]
      : []),
    // The Shell shows these. On the floor they stand beside the door.
    ...asks
      .filter(({ agent }) => agent === path)
      .map(({ id }) => ({
        id,
        column: Math.floor((area.allocation.width - 1) / 2) + 1,
        row,
      })),
  ];
}
/** Tell the floor what is new about the open chat. */
async function showFloor(ctx: Context, layout: ReturnType<typeof chatLayout>) {
  const now = { state: state.floor, work: state.work, waits: waits(layout) };
  const { allocation } = area;
  const change = Object.entries(now).filter(
    ([key, value]) =>
      JSON.stringify(value) !== JSON.stringify(allocation[key as "waits"]),
  );
  if (!change.length) return;
  const left = new Set(now.waits.map(({ id }) => id));
  const [answer] = allocation.waits.flatMap(({ id }) =>
    left.has(id) ? [] : (answers.get(id) ?? []),
  );
  for (const id of answers.keys()) if (!left.has(id)) answers.delete(id);
  await area.configure(ctx, {
    ...Object.fromEntries(change),
    // After a reload an old failure is no news.
    ...(now.state !== allocation.state && state.seen && { seen: true }),
    ...(answer && { answer }),
  });
}

function editor(thread?: Chat): InputField | undefined {
  if (state.view === "library")
    return {
      key: "library-filter",
      placeholder: "Search " + state.provider.label + " history",
      maxLength: 100,
      submit: "search",
      label: "Search provider history",
      mode: "search",
    };
  if (state.view === "chats" && state.chats.length)
    return {
      key: "filter",
      placeholder: "Search chats",
      maxLength: 100,
      submit: "search",
      label: "Search chats",
      mode: "search",
    };
  if (!thread || state.alternate) return;
  const title =
    thread.title && thread.title !== "New chat"
      ? thread.title
      : state.agent(thread).label;
  const running = pending(thread.status);
  const { editing } = state;
  // The server decides whether this turn can end. Only then offer it.
  const stop: InputField["stop"] =
    running && thread.stop && thread.request
      ? {
          action: "stop:" + state.turn,
          label: thread.stopping ? "Stopping" : "Stop",
          busy: !state.stoppable,
        }
      : undefined;
  if (editing)
    return {
      key: "waiting-" + editing.id,
      sensitive: true,
      placeholder: "Edit the waiting message",
      initial: editing.prompt,
      maxLength: 8192,
      submit: editing.gone ? "send" : "save",
      label: editing.gone ? "Send message" : "Save message",
      attach: true,
      mode: "send",
      stop,
    };
  return {
    key: state.binding(thread),
    sensitive: true,
    placeholder:
      thread.status === "conflict"
        ? thread.mode === "original"
          ? "Original unavailable. Check provider history."
          : "Read-only. Native session unavailable."
        : running
          ? thread.mode === "original"
            ? "Next message, written to the original"
            : "Next message, sent when this turn ends"
          : (thread.mode === "original" ? "Write to original · " : "Message ") +
            title.replace(/\p{Cc}/gu, " ").slice(0, 110),
    maxLength: 8192,
    submit: "send",
    label: running ? "Add to the queue" : "Send message",
    attach: true,
    mode: "send",
    disabled: thread.status === "conflict",
    // Also when nothing runs here: the server can be ahead of this screen.
    ...(thread.stop && { now: "now" }),
    stop,
  };
}

export default defineActor<ObjectValue>({
  description: {
    actorType: "agent-chat",
    description: "Private conversations on a spatial IPP canvas",
    messages: {
      "app.layout": message(["incoming"], "Size the local canvas"),
      "app.press": message(
        ["incoming"],
        "Choose a conversation or configure a new session",
      ),
      "app.open": message(
        ["incoming"],
        "Show one conversation, the list or the page for a new one",
      ),
      "app.input": message(
        ["incoming"],
        "Submit a prompt for the selected agent",
      ),
      "app.overlay": message(
        ["incoming"],
        "Stop the turn that runs, from the input line",
      ),
      "app.scroll": message(
        ["incoming"],
        "Scroll history, settings or the transcript",
      ),
      "app.hover": message(
        ["incoming"],
        "Reveal the time on one visible message",
      ),
      "app.touch": message(
        ["incoming"],
        "Light up the control under the pointer",
      ),
      "app.event": message(
        ["incoming"],
        "Apply an ordered conversation update",
      ),
      "app.received": message(["outgoing"], "Subscription update accepted"),
      "app.refresh": message(
        ["incoming"],
        "Apply an agent acknowledgement or result",
      ),
      "app.drawn": message(["outgoing"], "Applied conversation controls"),
    },
  },
  initialState: {},
  inspect: (view) => ({ selected: view.selected ?? null }),
  async start(ctx) {
    const providers = ctx.options.agents as Provider[];
    session = sessions(ctx, providers);
    state = new ChatModel(providers, await session.list());
    state.canExplore = session.canExplore;
    await state.resume(
      ctx.state.stack as ObjectValue | undefined,
      (address, beside) =>
        session.execute({ action: "open", address, beside }, (update) =>
          state.result(update),
        ),
    );
    host = await IppHostClient.connectTransport(
      new PortTransport(ippEndpoint.port, ippEndpoint.connection),
    );
    area = await openArea(ctx, host, String(ctx.options.manager), {
      x: -5,
      z: 3,
      allowFallback: true,
      width: 10,
      depth: 3,
      elevation: 1.25,
      title: "Chat",
    });
  },
  async receive(request, ctx) {
    const { type, payload } = request.message;

    if (type === "app.touch") {
      pane?.touch(payload);
      await ctx.reply(request, "app.drawn", {});
      return;
    }
    if (type === "app.event") {
      if (
        request.from.address !==
        String(ctx.options.services).replace(/\/services$/, "/controller")
      )
        throw Error("Invalid event source");
      await session.event(String(payload.path), payload.data as ObjectValue);
      await ctx.reply(request, "app.received", {});
      return;
    }
    let metadata: ObjectValue | undefined;
    let otherMetadata: ObjectValue | undefined;
    let submitted = false;
    let command: ObjectValue | null = null;
    let scroll: Scroll | undefined;
    if (type === "app.layout") {
      compact = Number(payload.width) < 680;
      if (!compact) state.alternate = false;
      height =
        compact || Number(payload.height) > 1.3 * Number(payload.width)
          ? 12
          : 6;
      pane ??= await ippGrid.createWindow(
        host,
        area.world,
        contract,
        String(payload.font),
        ctx.options.reducedMotion === true,
        String(payload.icons),
      );
    } else if (type === "app.hover") {
      if (payload.action === "other:transcript")
        otherMetadata = state.companion?.hover(String(payload.id));
      else if (payload.action === "transcript")
        metadata = state.hover(String(payload.id));
    } else if (type === "app.refresh") {
      state.foreground = payload.active === true;
      if (payload.asks) asks = payload.asks as typeof asks;
      for (const answer of (payload.answers ?? []) as FloorAnswer[])
        answers.set(answer.id, answer);
      for (const update of session.take()) state.result(update);
    } else if (type === "app.input") {
      const field = editor(state.active);
      if (
        payload.instance === area.address &&
        field &&
        !field.disabled &&
        payload.key === field.key &&
        (payload.action === field.submit || payload.action === field.now) &&
        typeof payload.text === "string" &&
        payload.text.trim() &&
        payload.text.length <= field.maxLength
      ) {
        if (field.submit === "search" && state.view === "library") {
          command = state.browse(0, payload.text.trim());
          submitted = true;
        } else if (field.submit === "search") {
          state.cursor = 0;
          state.query = payload.text.trim();
          state.listRow = 0;
          submitted = true;
          if (state.matches.length === 1)
            command = state.press("open:" + state.matches[0].id);
        } else if (state.active) {
          command =
            field.submit === "save"
              ? state.save(payload.text)
              : state.prompt({
                  address: state.active.address,
                  prompt: payload.text,
                  now: payload.action === field.now,
                });
          submitted = !!command;
          // Wait for the server here. A message that it refuses has to stay
          // in the line.
          if (command && command.action !== "send") {
            const result =
              command.action === "queue"
                ? await session.queue(command)
                : await session.steer(command);
            command = null;
            state.result(result);
            submitted = ["queued", "accepted", "changed"].includes(
              String(result.outcome),
            );
            if (submitted && state.editing?.gone) state.editing = undefined;
          }
        }
      }
      // Reject a late submit without republishing controls. That would
      // invalidate the current field while the user is already typing.
      if (!submitted && !state.notice) {
        await ctx.reply(request, "app.drawn", { submitted: false });
        return;
      }
    } else if (type === "app.scroll") {
      scroll = {
        id: String(payload.id),
        position:
          typeof payload.position === "number" ? payload.position : undefined,
        delta: typeof payload.delta === "number" ? payload.delta : 0,
      };
    } else if (type === "app.overlay") {
      if (payload.instance !== area.address) throw Error("Not this window");
      const action = String(payload.action);
      if (action.startsWith("stop:")) command = state.press(action);
    } else if (type === "app.press") {
      const action = String(payload.action);
      if (action.startsWith("other:")) state.companion?.press(action.slice(6));
      else {
        // The server lets the messages go, so the mark goes a little later.
        const id = `queue:${state.active?.id}`;
        if (/^(continue$|now:|drop:)/.test(action))
          answers.set(id, { id, no: action.startsWith("drop:") });
        command = state.press(action);
      }
    } else if (type === "app.open") {
      const id = String(payload.agent ?? "");
      if (!id) command = state.press(payload.view === "new" ? "new" : "chats");
      else {
        // Another screen may have started it.
        if (!state.chats.some((chat) => chat.id === id))
          await session.execute({ action: "list" }, (update) =>
            state.result(update),
          );
        if (state.active?.id === id && state.view === "thread")
          state.press("latest");
        else command = state.press("open:" + id);
      }
    } else throw Error("Unknown chat input");
    if (!pane) throw Error("No canvas");
    if (command?.action === "send") session.run(command);
    else if (command?.action === "steer") session.act(command);
    else if (command)
      await session.execute(command, (update) => state.result(update));
    const current = state.active;
    if (
      (command?.beside || String(payload.action).startsWith("artifact:")) &&
      state.companion
    )
      state.alternate = compact;
    const width = state.companion && !compact ? 19 : 10;
    if (area.allocation.width < width) {
      try {
        await area.configure(ctx, { width });
      } catch (error) {
        if (!String(error).includes("free, whole-cell")) throw error;
        state.press("return");
        state.notice = "No room beside this stack.";
      }
    }
    const layout = chatLayout(state, height, ippGrid.ink, scroll, metadata);
    const other =
      state.companion &&
      chatLayout(
        state.companion,
        height,
        ippGrid.ink,
        scroll,
        otherMetadata,
        true,
      );
    await showFloor(ctx, layout);
    const { planes, position } = await pane.render(
      state.alternate && other ? other : layout,
      compact ? undefined : other,
    );
    // The second panel goes before the tiles below it.
    if (area.allocation.width > width) await area.configure(ctx, { width });
    if (!state.alternate) state.stackPosition = position;
    // Reserve room for exposed headers from the initial jump. Opening more
    // sessions, browsing or picking a header must never move the camera.
    const { behind, headerHeight } = stackSize(height);
    const extent = height + (behind * headerHeight) / 60;
    if (type !== "app.scroll" && type !== "app.hover") {
      const field = editor(current);
      const widgets: Widget[] = field
        ? [{ anchor: "bottom-center", layout: "input", input: field }]
        : [];
      await contribute(
        ctx,
        area.address,
        widgets,
        [
          {
            id: "chat",
            label: "Chat",
            target: [5, extent / 2, 2],
            yaw: 0,
            pitch: 3,
            width: 9,
            height: extent + 2.25,
          },
          {
            id: "area",
            label: "Area",
            target: [5, extent / 2, 2],
            yaw: 21,
            pitch: 18,
            width: 13,
            height: extent + 5,
          },
          ...(other && !compact
            ? [
                {
                  id: "compare",
                  label: "Compare",
                  target: [9.5, extent / 2, 2] as [number, number, number],
                  yaw: 0,
                  pitch: 3,
                  width: 20,
                  height: extent + 2.25,
                },
              ]
            : []),
        ],
        state.view === "chats" && state.chats.length
          ? {
              "mod+k": "chats",
              arrowdown: "next",
              arrowup: "previous",
              enter: "choose",
            }
          : {
              "mod+k": "chats",
              ...(field?.stop &&
                !field.stop.busy && { "mod+.": field.stop.action }),
              ...(state.queue[0] && {
                "mod+enter": "now:" + state.queue[0].id,
              }),
            },
        current && !state.alternate
          ? `${current.provider}/${current.id}`
          : undefined,
      );
    }
    if (type !== "app.hover") {
      const selected = current
        ? {
            address: current.address,
            model: current.model,
            effort: current.effort,
            status: current.status,
            turns: current.count,
          }
        : null;
      const stack = state.checkpoint();
      if (
        JSON.stringify(ctx.state.stack) !== JSON.stringify(stack) ||
        JSON.stringify(ctx.state.selected) !== JSON.stringify(selected)
      )
        // Without the server this waits for the next change.
        await ctx
          .update((view) => {
            view.selected = selected;
            view.stack = stack;
          })
          .catch((error) => console.warn("Could not save the view", error));
    }
    await ctx.reply(request, "app.drawn", {
      submitted,
      surface: {
        address: area.address,
        ...panel,
        y: 0,
        width: 8,
        height: extent,
        touch: true,
        verticalMargin: height > 6 ? 234 : 150,
        planes,
      },
    });
  },
  async stop(ctx) {
    await session.close();
    try {
      await area?.close(ctx, async () => pane?.close());
    } finally {
      await host.close();
    }
  },
});
