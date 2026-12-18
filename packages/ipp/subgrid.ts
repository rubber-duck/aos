import type { Context } from "@aos";
import {
  restoreWorld,
  type HostClient,
  type StoredWorld,
  type WorldClient,
} from "./index";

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
};
export type Allocation = Placement & {
  id: string;
  address: string;
  owner: string;
  receipt: string;
  world: StoredWorld;
};

/** The manager owns the attachment. The caller authors the child using its
 * own IPP session on the same host. Pass the current message context on each call. */
export async function openSubgrid<W extends WorldClient>(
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
    async configure(current: Context, change: Partial<Placement>) {
      if (closed) throw Error("Subgrid session is closed");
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
