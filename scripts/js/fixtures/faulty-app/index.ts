import { defineActor, message, type ObjectValue } from "@aos";
import { openArea } from "@ipp/area";
import { type IppClient, IppHostClient, PortTransport } from "@ipp/sdk";

declare const ippEndpoint: { port: MessagePort; connection: bigint };
let host: IppHostClient;
let area: Awaited<ReturnType<typeof openArea<IppClient>>>;
const faults = ["throw", "large", "surface", "crash"];

export default defineActor<ObjectValue>({
  description: {
    actorType: "faulty-app",
    description: "Fails in the way its control says",
    messages: {
      "app.layout": message(["incoming"], "Set viewport"),
      "app.press": message(["incoming"], "Fail"),
      "app.drawn": message(["outgoing"], "Controls"),
    },
  },
  initialState: { pressed: 0 },
  async start(ctx) {
    host = await IppHostClient.connectTransport(
      new PortTransport(ippEndpoint.port, ippEndpoint.connection),
    );
    area = await openArea<IppClient>(ctx, host, String(ctx.options.manager), {
      width: 10,
      depth: 3,
      title: "Faulty",
      // Beside Chat, which would cover its controls.
      x: 7,
      z: 4,
    });
  },
  async receive(request, ctx) {
    const { type, payload } = request.message;
    if (type === "app.press")
      await ctx.update((state) => {
        state.pressed = Number(state.pressed) + 1;
      });
    if (payload.action === "throw") throw Error("This never works");
    // The page around the worker sees this one as the end of the worker.
    if (payload.action === "crash")
      (globalThis as unknown as { __aosReceive: unknown }).__aosReceive = null;
    const surface = {
      address: area.address,
      x: 1,
      y: 0,
      z: 2,
      width: 8,
      height: 2,
      note: payload.action === "large" ? "x".repeat(70_000) : "",
      planes: [
        {
          x: 1,
          y: 0,
          z: 2,
          width: 8,
          height: 2,
          units: payload.action === "surface" ? "many" : 60,
          controls: faults.map((action, i) => ({
            action,
            x: i * 120,
            y: 0,
            width: 110,
            height: 120,
          })),
        },
      ],
    };
    await ctx.reply(request, "app.drawn", { surface });
  },
  async stop(ctx) {
    try {
      await area?.close(ctx);
    } finally {
      await host?.close();
    }
  },
});
