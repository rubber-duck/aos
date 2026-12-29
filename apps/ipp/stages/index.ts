// Draws the Stages that stand on the grid, each with a floor of its own. The
// Shell keeps the connection to the server. It forwards what changed and
// reports what the user does, so this application needs no permission there.
import { defineActor, message, type ObjectValue } from "@aos";
import { messageParts } from "@aos/stage/draw";
import * as contract from "@ipp/sdk";
import { IppHostClient, PortTransport } from "@ipp/sdk";
import { type Screen, StageView } from "./view";

declare const ippEndpoint: { port: MessagePort; connection: bigint };

let host: IppHostClient;
let screen: Screen;
const views = new Map<string, StageView>();
/** Nodes of a large graph that did not fit into the last message. */
let rest: { address: string; volumes: object[]; adds: true }[] = [];

function at(area: unknown) {
  return [...views.values()].find((view) => view.floor === area);
}

export default defineActor<ObjectValue>({
  description: {
    actorType: "stages",
    description: "Draw what agents present on the grid",
    messages: {
      "app.layout": message(["incoming"], "Set viewport"),
      "app.refresh": message(["incoming"], "Draw what changed"),
      "app.press": message(["incoming"], "Press an element"),
      "app.touch": message(["incoming"], "Point at an element"),
      "app.scroll": message(["incoming"], "Scroll a Stage"),
      "app.input": message(["incoming"], "Text for an input on a Stage"),
      "stage.show": message(["incoming"], "Add, change or remove a Stage"),
      "stage.rows": message(["incoming"], "Rows of a table on a Stage"),
      "stage.said": message(["incoming"], "Why something did not work"),
      "stage.left": message(["incoming"], "The user has turned away from it"),
      "app.drawn": message(["outgoing"], "Stages and their controls"),
    },
  },
  initialState: {},
  async start(ctx) {
    host = await IppHostClient.connectTransport(
      new PortTransport(ippEndpoint.port, ippEndpoint.connection),
    );
    screen = {
      host,
      contract,
      manager: String(ctx.options.manager),
      reduced: ctx.options.reducedMotion === true,
      compact: false,
      font: "",
      icons: "",
    };
  },
  async receive(request, ctx) {
    const { type, payload } = request.message;
    const answer = (value: object = {}) =>
      ctx.reply(request, "app.drawn", value as ObjectValue);
    if (type === "stage.show") {
      const { stage, gone } = payload as {
        stage?: { address: string };
        gone?: string;
      };
      if (gone) {
        const view = views.get(gone);
        views.delete(gone);
        await view?.close(ctx);
      } else if (stage) {
        if (!views.has(stage.address))
          views.set(stage.address, new StageView(stage.address, host));
        views.get(stage.address)?.apply(payload);
      }
      return answer();
    }
    if (["stage.rows", "stage.said", "stage.left"].includes(type)) {
      const view = views.get(String(payload.stage));
      if (type === "stage.rows") view?.fill(payload as never);
      else if (type === "stage.said") view?.say(String(payload.text));
      else view?.leave();
      return answer();
    }
    if (type === "app.touch") {
      await Promise.all(
        [...views.values()].map((view) =>
          view.touch(view.floor === payload.address ? payload : {}),
        ),
      );
      return answer();
    }
    if (type === "app.layout") {
      const compact = Number(payload.width) < 680;
      Object.assign(screen, {
        compact,
        font: String(payload.font),
        icons: String(payload.icons),
      });
      for (const view of views.values()) view.changed = true;
    }
    let act: object | undefined;
    let submitted = false;
    const surfaces = new Map<string, object>();
    const crowded: string[] = [];
    const wanted: object[] = [];
    const failed: object[] = [];
    // An error in one Stage is about that Stage. The Shell says so in its frame.
    async function only(view: StageView, work: () => unknown) {
      try {
        await work();
      } catch (error) {
        failed.push({ stage: view.address, text: String(error) });
        const floor = await view.clear(ctx, screen);
        if (!floor) return;
        surfaces.set(floor.address, floor);
        rest = rest.filter((part) => part.address !== floor.address);
      }
    }
    const view = at(payload.instance ?? payload.address);
    if (type === "app.press" || type === "app.input" || type === "app.scroll") {
      // Only one thing in the World has the focus.
      if (type === "app.press")
        for (const other of views.values()) if (other !== view) other.leave();
      if (view)
        await only(view, () => {
          if (type === "app.press")
            act = view.press(
              String(payload.action),
              payload.seen as number | undefined,
            );
          else if (type === "app.scroll") view.move(payload);
          else {
            const typed = view.type(String(payload.key), String(payload.text));
            act = typed?.act;
            submitted = !!typed;
          }
        });
    } else if (type !== "app.refresh" && type !== "app.layout")
      throw Error("Unsupported message");

    // One Stage for each message, as several can be too much for one.
    const next = [...views.values()].find((view) => view.changed);
    const [part] = rest;
    if (part) {
      surfaces.set(part.address, part);
      rest = rest.slice(1);
    }
    // Without a font there is nothing to draw with yet.
    else if (screen.font && next)
      await only(next, async () => {
        const surface = await next.draw(ctx, screen);
        if (!surface) return crowded.push(next.address);
        const { address } = surface;
        const [volumes, ...others] = messageParts(surface.volumes);
        surfaces.set(address, { ...surface, volumes });
        rest = others.map((volumes) => ({ address, volumes, adds: true }));
        wanted.push(...next.wanted());
      });
    const result = () => ({
      surfaces: [...surfaces.values()],
      crowded,
      wanted,
      failed,
      submitted,
      more:
        rest.length > 0 ||
        (!!screen.font && [...views.values()].some((v) => v.changed)),
      // A pressed field takes the keyboard.
      typing:
        type === "app.press" && String(payload.action).startsWith("edit:"),
      ...(act && view && { act: { stage: view.address, ...act } }),
    });
    try {
      await answer(result());
    } catch (error) {
      if (!next) throw error;
      await only(next, () => {
        throw error;
      });
      await answer(result());
    }
  },
  async stop(ctx) {
    try {
      await Promise.all([...views.values()].map((view) => view.close(ctx)));
    } finally {
      views.clear();
      await host?.close();
    }
  },
});
