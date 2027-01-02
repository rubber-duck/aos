import type { Context } from "@aos";
import {
  restoreWorld,
  type HostClient,
  type StoredWorld,
  type WorldClient,
} from "./index";

// The renderer of the World, where it runs beside the application.
declare const ippGrid: { floors: WeakMap<object, number> } | undefined;

/**
 * What an application is doing, shown by its floor. `busy` is an agent at work,
 * `attention` waits for the user, and `error` and `done` are how it ended. A
 * state holds until you set another one or null. `done` ends by itself once the
 * user has turned to the application.
 */
export type FloorState = "busy" | "attention" | "error" | "done";
/**
 * The steps of the current work. Finished ones fill the front row of the floor
 * from the left, and the next one is open while it is `running`. Leave out
 * `total` if nobody knows it. AOS has not seen these steps itself, so they are
 * shown weaker than those of an agent.
 */
export type FloorWork = { done: number; running?: boolean; total?: number };
/**
 * Something on the floor that waits for the user, like a question. A path of
 * light leads from the front edge to its place, so `row` is the first one in
 * front of it. Rows count from the back.
 */
export type FloorWait = { id: string; column: number; row: number };
/**
 * The messages that wait until the application can take them. They stand at the
 * right end of its floor. `held` ones wait for the user first.
 */
export type FloorQueue = { count: number; held?: boolean };
/**
 * How the user answered something that waited. Without it nobody knows of an
 * answer, and the mark only goes away.
 */
export type FloorAnswer = {
  id: string;
  /** It was declined. */
  no?: boolean;
  /** It was answered in the Shell and not on the floor. */
  shell?: boolean;
};
export type Placement = {
  x: number;
  z: number;
  width: number;
  depth: number;
  elevation: number;
  color: string;
  title: string;
  /** The Area it belongs to, which a line over the ground shows. */
  connectTo: string | null;
  state: FloorState | null;
  work: FloorWork | null;
  /** The newest one is last. */
  waits: FloorWait[];
  queued: FloorQueue | null;
};
export type Allocation = Placement & {
  id: string;
  address: string;
  owner: string;
  receipt: string;
  /** When its floor has built up, as Date.now() counts. Panels wait for it. */
  builtAt: number;
  /** How long what stands on it takes to fold up, in seconds. */
  foldSeconds: number;
  world: StoredWorld;
};

/** The manager owns the attachment. The caller authors the child using its
 * own IPP session on the same host. Pass the current message context on each call. */
export async function openArea<W extends WorldClient>(
  ctx: Context,
  host: HostClient<W>,
  manager: string,
  spec: Pick<Placement, "width" | "depth"> &
    Partial<Placement> & {
      /** Use the nearest free position if the preferred launch cells are occupied. */
      allowFallback?: boolean;
      /** The user has had it before, so it stands there and does not open again. */
      restored?: boolean;
    },
) {
  const grant = (await ctx.call(manager, "world.allocate", spec)) as Allocation;
  const { address } = grant;
  const release = (current: Context) => current.call(address, "world.release");
  let world: W;
  // Panels that come later wait for the floor below them, also after it grew.
  function built({ builtAt }: Allocation) {
    if (typeof ippGrid !== "undefined") ippGrid.floors.set(world, builtAt);
  }
  try {
    world = await host.openWorld(restoreWorld(grant.world));
    built(grant);
  } catch (error) {
    await release(ctx);
    throw error;
  }
  let allocation = grant;
  let closed = false;
  let released = false;
  return {
    address,
    world,
    // Last receipt for this handle. User drags update the instance's live state.
    get allocation() {
      return allocation;
    },
    async configure(
      current: Context,
      /** With `allowFallback` it moves to the nearest place with enough room. */
      change: Partial<Placement> & {
        allowFallback?: boolean;
        /** Goes with the `waits` without the one that was answered. */
        answer?: FloorAnswer;
        /** The user knows this `state` already, like a failure before a reload. */
        seen?: boolean;
      },
    ) {
      if (closed) throw Error("This Area is closed");
      allocation = (await current.call(
        address,
        "world.configure",
        change,
      )) as Allocation;
      built(allocation);
      return allocation;
    },
    /**
     * Takes the floor away. `content` closes what stands on it, after that has
     * folded down. Without it the floor goes from under whatever is there.
     */
    async close(current: Context, content?: () => Promise<unknown>) {
      if (released) return;
      if (!closed) {
        try {
          if (content) {
            const { foldSeconds } = (await current.call(
              address,
              "world.configure",
              { folded: true },
            )) as Allocation;
            await current.sleep(1000 * foldSeconds);
          }
        } finally {
          try {
            await content?.();
          } finally {
            await world.close();
            closed = true;
          }
        }
      }
      await release(current);
      released = true;
    },
  };
}
