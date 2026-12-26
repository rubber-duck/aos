// Draws the Stages that stand on the grid, each with a floor of its own. The
// Shell keeps the connection to the server. It forwards what changed and
// reports what the user does, so this application needs no permission there.
import { defineActor, message, type ObjectValue } from "@aos";
import * as contract from "@ipp/sdk";
import { IppHostClient, PortTransport } from "@ipp/sdk";
import { type Screen, StageView } from "./view";

declare const ippEndpoint: { port: MessagePort; connection: bigint };

let host: IppHostClient;
let screen: Screen;
const views = new Map<string, StageView>();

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
    if (type === "stage.rows" || type === "stage.said") {
      const view = views.get(String(payload.stage));
      if (type === "stage.rows") view?.fill(payload as never);
      else view?.say(String(payload.text));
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
    const view = at(payload.instance ?? payload.address);
    if (type === "app.press")
      act = view?.press(
        String(payload.action),
        payload.seen as number | undefined,
      );
    else if (type === "app.scroll") view?.move(payload);
    else if (type === "app.input") {
      const typed = view?.type(String(payload.key), String(payload.text));
      act = typed?.act;
      submitted = !!typed;
    } else if (type !== "app.refresh" && type !== "app.layout")
      throw Error("Unsupported message");

    // Without a font there is nothing to draw with yet.
    const surfaces: object[] = [];
    const crowded: string[] = [];
    const wanted: object[] = [];
    if (screen.font)
      for (const view of views.values()) {
        if (!view.changed) continue;
        const surface = await view.draw(ctx, screen);
        if (surface) surfaces.push(surface);
        else crowded.push(view.address);
        wanted.push(...view.wanted());
      }
    await answer({
      surfaces,
      crowded,
      wanted,
      submitted,
      // A pressed field takes the keyboard.
      typing:
        type === "app.press" && String(payload.action).startsWith("edit:"),
      ...(act && view && { act: { stage: view.address, ...act } }),
    });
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
