import {
  type Actor,
  type Context,
  type Description,
  type Message,
  type ObjectValue,
  defineActor,
  message,
} from "@aos";
import { ActorSocketTransport, type MessageTransport } from "./transport";
export { ActorSocketTransport, type MessageTransport } from "./transport";

export type WorldReference = {
  readonly id: bigint;
  readonly incarnation: bigint;
};
export type StoredWorld = { id: string; incarnation: string };
export function storeWorld(world: WorldReference): StoredWorld {
  return { id: String(world.id), incarnation: String(world.incarnation) };
}
export function restoreWorld(value: StoredWorld): WorldReference {
  for (const field of [value.id, value.incarnation])
    if (!/^[0-9]+$/.test(field) || BigInt(field) > 0xffffffffffffffffn)
      throw new Error("Invalid IPP world reference");
  return { id: BigInt(value.id), incarnation: BigInt(value.incarnation) };
}
export interface WorldClient {
  close(): Promise<void>;
}
export interface HostClient<W extends WorldClient> {
  createWorld(options: {
    symbolicId?: string;
    selectedSystems: readonly string[];
    temporary?: boolean;
    canvas?: { extent: readonly [number, number]; unitsPerMetre: number };
  }): Promise<{ reference: WorldReference }>;
  openWorld(reference: WorldReference): Promise<W>;
  destroyWorld(reference: WorldReference): Promise<unknown>;
  close(): Promise<void>;
}
export interface WorldSession<S extends ObjectValue, W extends WorldClient> {
  readonly ctx: Context;
  readonly host: HostClient<W>;
  readonly world: W;
  readonly reference: WorldReference;
  readonly model: S;
  update(change: (model: S) => void): Promise<void>;
  /** Declare stable symbolic identities authored by this package, excluding borrowed entities. */
  own(symbol: string): void;
  /** Serialize callbacks with actor messages and reload; errors remain observable. */
  run(action: () => Promise<void>): Promise<void>;
  sendAgent(type: string, payload: ObjectValue): Promise<void>;
}
export interface WorldDefinition<S extends ObjectValue, W extends WorldClient> {
  description: Description;
  initialState: S;
  connect(transport: MessageTransport): Promise<HostClient<W>>;
  create: {
    symbolicId?: string;
    selectedSystems: readonly string[];
    canvas?: { extent: readonly [number, number]; unitsPerMetre: number };
  };
  /** Custom adapters (e.g. IPP worker ports) preserve the same binary transport contract. */
  transport?(ctx: Context): Promise<MessageTransport>;
  mount(session: WorldSession<S, W>): Promise<void>;
  receive?(request: Message, session: WorldSession<S, W>): Promise<void>;
  unmount?(session: WorldSession<S, W>): Promise<void>;
  /** Remove obsolete framework-owned declarations, never unrelated/borrrowed world content. */
  remove?(symbols: string[], session: WorldSession<S, W>): Promise<void>;
}

/** Application is the registry entrypoint; its SDK/framework imports share its pinned build. */
export function defineWorldActor<S extends ObjectValue, W extends WorldClient>(
  definition: WorldDefinition<S, W>,
): Actor {
  let session: WorldSession<S, W> | undefined;
  let transport: MessageTransport | undefined;
  let host: HostClient<W> | undefined;
  let serial = Promise.resolve();
  let closing = false;
  let unmounted = false;
  const run = (action: () => Promise<void>): Promise<void> => {
    if (closing) return Promise.reject(new Error("World actor is closing"));
    const result = serial.then(action);
    serial = result.catch(() => {});
    return result;
  };
  const incoming = Object.fromEntries(
    [
      "world.info",
      "world.reload",
      "world.attach",
      "world.detach",
      "world.close",
      "world.destroy",
    ].map((name) => [name, message(["incoming"], name)]),
  );
  return defineActor<ObjectValue>({
    description: {
      ...definition.description,
      messages: {
        ...definition.description.messages,
        ...incoming,
        "world.result": message(
          ["outgoing"],
          "World reference, lifecycle or attachment result",
        ),
      },
    },
    initialState: {
      model: definition.initialState,
      world: null,
      owned: [],
      attachment: null,
      phase: "starting",
    },
    async start(ctx) {
      closing = false;
      unmounted = false;
      transport = await (definition.transport?.(ctx) ??
        ActorSocketTransport.open(
          ctx,
          String(
            ctx.options.socketService ??
              `/${ctx.address.split("/")[1]}/os/websocket`,
          ),
          String(ctx.options.url),
        ));
      try {
        host = await definition.connect(transport);
        let saved = ctx.state.world as StoredWorld | null;
        if (!saved) {
          const created = await host.createWorld({
            ...definition.create,
            temporary: false,
          });
          saved = storeWorld(created.reference);
          await ctx.update((state) => {
            state.world = saved;
          });
        }
        const reference = restoreWorld(saved);
        const world = await host.openWorld(reference);
        const owned = new Set<string>();
        session = {
          ctx,
          host,
          world,
          reference,
          get model() {
            return ctx.state.model as S;
          },
          update: (change) => ctx.update((state) => change(state.model as S)),
          own(symbol) {
            if (!symbol || symbol.length > 256)
              throw new Error("Invalid owned symbol");
            owned.add(symbol);
          },
          run,
          async sendAgent(type, payload) {
            const agent = ctx.options.agent;
            if (typeof agent !== "string")
              throw new Error("World has no configured agent address");
            await ctx.send(agent, type, payload);
          },
        };
        await definition.mount(session);
        const obsolete = (ctx.state.owned as string[]).filter(
          (symbol) => !owned.has(symbol),
        );
        if (obsolete.length) {
          if (!definition.remove)
            throw new Error(
              "Reload removed declarations but package has no removal handler",
            );
          await definition.remove(obsolete, session);
        }
        await ctx.update((state) => {
          state.owned = [...owned];
          state.phase = "ready";
        });
        await ctx.emit("world.ready", "IPP world session ready", {
          world: saved,
        });
      } catch (error) {
        await host?.close().catch(() => {});
        await transport.close().catch(() => {});
        throw error;
      }
    },
    async receive(request, ctx) {
      if (!session) throw new Error("World is not ready");
      const retained = session;
      const current = {
        ...retained,
        ctx,
        get model() {
          return retained.model;
        },
      };
      await run(async () => {
        const p = request.message.payload;
        switch (request.message.type) {
          case "world.info":
            await ctx.reply(request, "world.result", {
              world: ctx.state.world,
              attachment: ctx.state.attachment,
              phase: ctx.state.phase,
              model: ctx.state.model,
            });
            break;
          case "world.attach": {
            if (ctx.state.attachment)
              throw new Error("World is already attached");
            if (typeof p.parent !== "string")
              throw new Error("Parent actor address required");
            const attachment = await ctx.call(p.parent, "world.attach-child", {
              world: ctx.state.world,
              placement: p.placement ?? {},
            });
            await ctx.update((state) => {
              state.attachment = { parent: p.parent as string, ...attachment };
            });
            await ctx.reply(request, "world.result", {
              attachment: ctx.state.attachment,
            });
            break;
          }
          case "world.detach": {
            const attachment = ctx.state.attachment as ObjectValue | null;
            if (attachment)
              await ctx.call(
                attachment.parent as string,
                "world.detach-child",
                { world: ctx.state.world, receipt: attachment.receipt ?? null },
              );
            await ctx.update((state) => {
              state.attachment = null;
            });
            await ctx.reply(request, "world.result", { detached: true });
            break;
          }
          case "world.reload": {
            if (typeof p.package !== "string" || typeof p.version !== "string")
              throw new Error("Explicit package and version required");
            const built = await ctx.call(
              `/${ctx.address.split("/")[1]}/_packages`,
              "packages.build",
              {
                name: p.package,
                version: p.version,
                export: p.export ?? ".",
                platform: ctx.options.platform ?? "native",
              },
            );
            await ctx.reply(request, "world.result", {
              restarting: true,
              build: built.build,
            });
            await ctx.restart(built.build as string);
            break;
          }
          case "world.close":
            await ctx.reply(request, "world.result", {
              closing: true,
              world: ctx.state.world,
            });
            await ctx.stop();
            break;
          case "world.destroy":
            if (ctx.state.attachment)
              throw new Error("Detach the world before destroying it");
            if (!unmounted) {
              await definition.unmount?.(retained);
              unmounted = true;
            }
            await session?.host.destroyWorld(session.reference);
            await ctx.update((state) => {
              state.world = null;
              state.owned = [];
              state.phase = "destroyed";
            });
            await ctx.reply(request, "world.result", { destroyed: true });
            await ctx.stop();
            break;
          default:
            if (!definition.receive)
              throw new Error("Unsupported world message");
            await definition.receive(request, current);
        }
      });
    },
    async stop(ctx) {
      closing = true;
      await serial;
      try {
        if (session && !unmounted) {
          await definition.unmount?.(session);
          unmounted = true;
        }
      } finally {
        await host?.close();
        await transport?.close();
        if (ctx.state.phase !== "destroyed")
          await ctx.update((state) => {
            state.phase = "closed";
          });
        session = undefined;
      }
    },
  });
}
