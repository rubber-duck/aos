import { incoming } from "./shell.mjs";

const integer = (minimum) => ({ type: "integer", minimum });
// The host adds who asked. Only its own gateway is believed.
const reader = { type: "string", maxLength: 512 };
const messages = {
  "shell.screen": {
    ...incoming("Supply a protected image to the host Shell"),
    schema: {
      type: "object",
      properties: {
        reader,
        ticket: { type: "string", pattern: "^[0-9a-f]{48}$" },
      },
      required: ["reader", "ticket"],
      additionalProperties: false,
    },
  },
  "shell.read": {
    ...incoming("Read what is on screen as text, with a number per element"),
    schema: {
      type: "object",
      properties: {
        element: integer(1),
        since: integer(1),
        reader,
        searchOwner: reader,
        search: {
          type: "object",
          properties: {
            text: { type: "string", maxLength: 160 },
            cursor: { type: "string", maxLength: 160 },
            limit: { type: "integer", minimum: 1, maximum: 20 },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
  "shell.focus": {
    ...incoming("Highlight elements by number. An empty list clears it"),
    schema: {
      type: "object",
      properties: {
        elements: { type: "array", maxItems: 12, items: integer(1) },
        note: { type: "string", maxLength: 120 },
        reader,
      },
      required: ["elements"],
      additionalProperties: false,
    },
  },
  "shell.reveal": {
    ...incoming("Move the camera to one element"),
    schema: {
      type: "object",
      properties: { element: integer(1), reader },
      required: ["element"],
      additionalProperties: false,
    },
  },
};

// The part of the Shell an assistant talks to. Reading, highlighting and
// moving the camera are separate actions, so each can be granted alone.
// It sits under the host's own name, like every service another host may
// reach through its link. Worlds and applications do not.
export async function startScreenService(
  host,
  view,
  repaint,
  { gateway, reading, uploadScreen } = {},
) {
  const address = `${host.namespace}/shell`;
  const feed = "_state-changes";
  let queued;
  const service = host.register(
    address,
    {
      actorType: "screen-view",
      description:
        "What is on this screen, for an assistant to read and point at",
      messages,
    },
    async (request) => {
      const { type, payload } = request.message;
      let result;
      if (type === "shell.screen") {
        if (!gateway || request.from.id !== gateway || !uploadScreen)
          throw Error("Only the host Shell can request a protected image");
        reading?.read(payload.reader);
        await uploadScreen(payload.ticket);
        result = { captured: true };
      } else if (type === "shell.read") {
        const { from } = request;
        reading?.read((from.id === gateway && payload.reader) || from.address);
        result = view.read(
          payload,
          from.id === gateway ? payload.searchOwner : from.id,
        );
      } else if (type === "shell.focus") {
        const { elements, note } = payload;
        const text = note?.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
        if (elements.length) result = view.focus(elements, text || undefined);
        else {
          view.clear();
          result = { focused: [], offscreen: [] };
        }
        repaint();
      } else if (type === "shell.reveal") {
        const shown = view.requestReveal(payload.element);
        repaint();
        let timer;
        try {
          await Promise.race([
            shown,
            new Promise((_, fail) => {
              timer = setTimeout(
                () => fail(Error("This screen is not being drawn right now")),
                5000,
              );
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        result = { revealed: payload.element };
      } else throw Error("Unsupported Shell view action");
      await host.reply(service, request, "shell.result", result);
    },
    false,
  );
  const observers = new Map();
  service.observers.set(feed, observers);
  // The same outbox as any other actor: subscribe, read the state once, then
  // apply changes. Movement is settled into at most four updates a second.
  const publish = () => host.view(service, view.read());
  const watch = () => reading?.follow(observers.size > 0);
  const outbox = host.register(
    `${address}/${feed}`,
    {
      actorType: "outbox",
      description: "Changes to this screen's text view",
      messages: {
        subscribe: incoming("Receive changes to the screen text"),
        unsubscribe: incoming("Stop receiving changes"),
      },
    },
    async (request) => {
      const adding = request.message.type === "subscribe";
      if (adding) {
        observers.set(request.from.id, request.from);
        await publish();
      } else host.forgetObserver(service, feed, request.from);
      watch();
      await host.reply(
        outbox,
        request,
        adding ? "subscribed" : "unsubscribed",
        { active: observers.size > 0 },
      );
    },
    true,
    true,
  );
  return {
    actor: service.actor,
    address,
    changed() {
      watch();
      if (queued || !observers.size) return;
      queued = setTimeout(() => {
        queued = undefined;
        publish().catch((error) => host.errors.push(String(error)));
      }, 250);
    },
  };
}
