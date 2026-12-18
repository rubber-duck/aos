import {
  type Context,
  type ResourceRef,
  defineActor,
  message,
  type ObjectValue,
} from "@aos";
import {
  contribute,
  setAttention,
  type Widget,
  type InputField,
} from "@ipp/shell";
import { openSubgrid } from "@ipp/subgrid";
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
    close(): Promise<void>;
  }>;
};
let host: IppHostClient;
let area: Awaited<ReturnType<typeof openSubgrid<IppClient>>>;
let pane: Awaited<ReturnType<typeof ippGrid.createWindow>> | undefined;
let height = 6;
let state: ChatModel;

let session: ReturnType<typeof sessions>;
let signaled = false;
let compact = false;
let requestId: string | undefined;

// Only the permission check determines whether we can signal. A previous
// operator decision is useful for explaining the current state to the user.
async function indicator(ctx: Context, ask: boolean) {
  const resource = ctx.options.shellResource as unknown as ResourceRef;
  if (!resource || !ctx.options.access) return;
  const access = String(ctx.options.access);
  try {
    if (await ctx.auth.self.can("shell.attention", resource)) {
      state.indicator = "allowed";
      requestId = undefined;
      return;
    }
    signaled = false;
    if (requestId) {
      const result = await ctx.call(access, "access.status", { id: requestId });
      state.indicator = String(result.status);
      if (result.status === "pending") return;
      requestId = undefined;
    } else if (state.indicator === "allowed") state.indicator = "local";
    if (ask) {
      const request = await ctx.call(access, "access.request", {
        role: "shell-attention",
        purpose:
          "Show one dot on Chat in the application menu when a reply or failure is unread.",
        reason:
          "You can work in another application and still notice a reply. Only the on/off flag is shared with the Shell.",
      });
      requestId = String(request.id);
      state.indicator = "pending";
    }
  } catch {
    requestId = undefined;
    state.indicator = "local";
    if (ask)
      state.notice =
        "Could not request access. Check Access in the status bar.";
  }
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
  return {
    key: state.binding(thread),
    placeholder:
      thread.status === "conflict"
        ? thread.mode === "original"
          ? "Original unavailable. Check provider history."
          : "Read-only. Native session unavailable."
        : (thread.mode === "original" ? "Write to original · " : "Message ") +
          title.replace(/\p{Cc}/gu, " ").slice(0, 110),
    maxLength: 8192,
    submit: "send",
    label: "Send message",
    attach: true,
    mode: "send",
    disabled: pending(thread.status) || thread.status === "conflict",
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
      "app.input": message(
        ["incoming"],
        "Submit a prompt for the selected agent",
      ),
      "app.scroll": message(
        ["incoming"],
        "Scroll history, settings or the transcript",
      ),
      "app.hover": message(
        ["incoming"],
        "Reveal the time on one visible message",
      ),
      "app.event": message(
        ["incoming"],
        "Apply an ordered conversation update",
      ),
      "app.received": message(["outgoing"], "Subscription update accepted"),
      "access.changed": message(
        ["incoming"],
        "Recheck the unread indicator permission",
      ),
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
    area = await openSubgrid(ctx, host, String(ctx.options.manager), {
      x: -5,
      z: 3,
      allowFallback: true,
      width: 10,
      depth: 3,
      elevation: 1.25,
      title: "Chat",
      color: ippGrid.palette.accent,
    });
  },
  async receive(request, ctx) {
    const { type, payload } = request.message;

    if (type === "access.changed") {
      if (
        request.from.address !==
        String(ctx.options.access).replace(/\/access$/, "/controller")
      )
        throw Error("Invalid authorization notification");
      await indicator(ctx, false);
      await ctx.reply(request, "app.received", {});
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
      for (const update of session.take()) state.result(update);
    } else if (type === "app.input") {
      const field = editor(state.active);
      if (
        payload.instance === area.address &&
        field &&
        !field.disabled &&
        payload.key === field.key &&
        payload.action === field.submit &&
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
          command = state.prompt({
            address: state.active.address,
            prompt: payload.text,
          });
          submitted = !!command;
        }
      }
      // Reject a late submit without republishing controls. That would
      // invalidate the current field while the user is already typing.
      if (!submitted) {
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
    } else if (type === "app.press") {
      const action = String(payload.action);
      if (action === "attention" && state.panel === "details")
        await indicator(ctx, true);
      else if (action.startsWith("other:"))
        state.companion?.press(action.slice(6));
      else command = state.press(action);
    } else throw Error("Unknown chat input");
    if (!pane) throw Error("No canvas");
    if (command?.action === "send") session.run(command);
    else if (command)
      await session.execute(command, (update) => state.result(update));
    const current = state.active;
    if (
      (command?.beside || String(payload.action).startsWith("artifact:")) &&
      state.companion
    )
      state.alternate = compact;
    const requested = state.indicator === "allowed" && state.unread.size > 0;
    if (requested !== signaled) {
      if (await setAttention(ctx, area.address, requested))
        signaled = requested;
    }
    const width = state.companion && !compact ? 19 : 10;
    if (area.allocation.width !== width) {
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
    const { planes, position } = await pane.render(
      state.alternate && other ? other : layout,
      compact ? undefined : other,
    );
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
            id: "shelf",
            label: "Shelf",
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
          : { "mod+k": "chats" },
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
        await ctx.update((view) => {
          view.selected = selected;
          view.stack = stack;
        });
    }
    await ctx.reply(request, "app.drawn", {
      submitted,
      surface: {
        address: area.address,
        x: 1,
        y: 0,
        z: 2,
        width: 8,
        height: extent,
        verticalMargin: height > 6 ? 234 : 150,
        planes,
      },
    });
  },
  async stop(ctx) {
    await session.close();
    try {
      await pane?.close();
      await area?.close(ctx);
    } finally {
      await host.close();
    }
  },
});
