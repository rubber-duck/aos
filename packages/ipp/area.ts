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
 * What an application is doing, shown as a wave through its floor. `busy` is
 * white and rolls on, `attention` is yellow, `error` red and `done` green. A
 * state holds until you set another one or null. `done` ends by itself once the
 * user has turned to the application.
 */
export type FloorState = "busy" | "attention" | "error" | "done";
export type Placement = {
  x: number;
  z: number;
  width: number;
  depth: number;
  elevation: number;
  color: string;
  title: string;
  connector: string | null;
  connectTo: string | null;
  state: FloorState | null;
};
export type Allocation = Placement & {
  id: string;
  address: string;
  owner: string;
  receipt: string;
  /** When its floor has built up, as Date.now() counts. Panels wait for it. */
  builtAt: number;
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
    },
) {
  const grant = (await ctx.call(manager, "world.allocate", spec)) as Allocation;
  const { address } = grant;
  const release = (current: Context) => current.call(address, "world.release");
  let world: W;
  try {
    world = await host.openWorld(restoreWorld(grant.world));
    if (typeof ippGrid !== "undefined")
      ippGrid.floors.set(world, grant.builtAt);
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
      change: Partial<Placement> & { allowFallback?: boolean },
    ) {
      if (closed) throw Error("This Area is closed");
      allocation = (await current.call(
        address,
        "world.configure",
        change,
      )) as Allocation;
      return allocation;
    },
    async close(current: Context) {
      if (released) return;
      if (!closed) {
        await world.close();
        closed = true;
      }
      await release(current);
      released = true;
    },
  };
}
