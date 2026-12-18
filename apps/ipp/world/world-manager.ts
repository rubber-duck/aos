import { message, type Context, type Message, type ObjectValue } from "@aos";
import { storeWorld, type WorldReference } from "@ipp";
import type { Allocation, Placement } from "@ipp/subgrid";

declare const ippGrid: { palette: Record<string, string> };
const tint = { type: "string", pattern: "^#[0-9a-fA-F]{6}$" };
const coordinates: ObjectValue = {
  width: { type: "integer", minimum: 1, maximum: 32 },
  depth: { type: "integer", minimum: 1, maximum: 32 },
  elevation: { type: "number", minimum: 0.25, maximum: 12, multipleOf: 0.25 },
  color: tint,
  connector: { anyOf: [tint, { type: "null" }] },
  connectTo: { anyOf: [{ type: "string", maxLength: 512 }, { type: "null" }] },
  title: { type: "string", minLength: 1, maxLength: 10, pattern: "^[ -~]+$" },
  x: { type: "integer", minimum: -32, maximum: 31 },
  z: { type: "integer", minimum: -32, maximum: 31 },
};

function action(
  description: string,
  properties: ObjectValue,
  required: string[],
) {
  return message(["incoming"], description, {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  });
}
export const worldActions = {
  "world.allocate": action(
    "Reserve a shelf and a spatial IPP world",
    { ...coordinates, allowFallback: { type: "boolean" } },
    ["width", "depth"],
  ),
  // These private actions accept only the registered instance as the sender.
  "shelf.configure": action(
    "Move, resize or decorate this shelf",
    coordinates,
    [],
  ),
  "shelf.reposition": action(
    "Apply a user drag if the destination is free",
    { x: { type: "integer" }, z: { type: "integer" } },
    ["x", "z"],
  ),
  "shelf.release": action("Retire this shelf and its temporary world", {}, []),
};

export type Rect = Pick<Placement, "x" | "z" | "width" | "depth">;
type Attachment = {
  world: WorldReference;
  attachment: { id: bigint };
  closed: Promise<void>;
};
export type Area = Placement & {
  id: string;
  address: string;
  owner: string;
  ref: { current: Attachment | null };
};

function fits({ x, z, width, depth }: Rect, occupied: Rect[]) {
  return (
    x >= -32 &&
    z >= -32 &&
    x + width <= 32 &&
    z + depth <= 32 &&
    occupied.every(
      (r) =>
        x + width <= r.x ||
        r.x + r.width <= x ||
        z + depth <= r.z ||
        r.z + r.depth <= z,
    )
  );
}

function place(
  p: ObjectValue,
  occupied: Rect[],
  owner: string,
  current?: Area,
): Placement {
  const number = (key: keyof Rect | "elevation", fallback?: number) => {
    const value = p[key] === undefined ? fallback : p[key];
    if (typeof value !== "number" || !Number.isFinite(value))
      throw Error(`Expected a numeric ${key}`);
    return value;
  };
  const width = number("width", current?.width);
  const depth = number("depth", current?.depth);
  const elevation = number("elevation", current?.elevation ?? 1);
  const color =
    p.color === undefined
      ? (current?.color ?? ippGrid.palette.accent)
      : p.color;
  if (![width, depth].every((n) => Number.isInteger(n) && n >= 1 && n <= 32))
    throw Error("Subgrid dimensions must be 1–32 whole cells");
  if (!Number.isInteger(4 * elevation) || elevation < 0.25 || elevation > 12)
    throw Error("Elevation must be 0.25–12 in quarter-cell steps");
  if (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color))
    throw Error("Expected a #RRGGBB color");
  const connector =
    p.connector === undefined ? (current?.connector ?? null) : p.connector;
  if (
    connector !== null &&
    (typeof connector !== "string" || !/^#[0-9a-f]{6}$/i.test(connector))
  )
    throw Error("Expected a #RRGGBB connector or null");
  const connectTo =
    p.connectTo === undefined ? (current?.connectTo ?? null) : p.connectTo;
  if (connectTo !== null && typeof connectTo !== "string")
    throw Error("Invalid trace endpoint");
  const name = owner.split("/").pop() || "App";
  const title =
    p.title === undefined
      ? (current?.title ?? name[0].toUpperCase() + name.slice(1, 10))
      : p.title;
  if (
    typeof title !== "string" ||
    !/^[ -~]{1,10}$/.test(title) ||
    !title.trim()
  )
    throw Error("Expected a short shelf title");
  const spec = { width, depth, elevation, color, title, connector, connectTo };
  let preferredX = -width / 2,
    preferredZ = -depth / 2;
  if (current || p.x !== undefined || p.z !== undefined) {
    const x = number("x", current?.x),
      z = number("z", current?.z);
    if (!Number.isInteger(x) || !Number.isInteger(z))
      throw Error("Expected whole-cell coordinates");
    if (fits({ x, z, width, depth }, occupied)) return { ...spec, x, z };
    if (current || p.allowFallback !== true)
      throw Error("Subgrid needs a free, whole-cell position within the room");
    preferredX = x;
    preferredZ = z;
  }
  // Find the nearest free position, with a stable row-major tie break.
  let best: Placement | undefined,
    distance = Infinity;
  for (let z = -32; z + depth <= 32; z++) {
    for (let x = -32; x + width <= 32; x++) {
      const d = (x - preferredX) ** 2 + (z - preferredZ) ** 2;
      if (d < distance && fits({ x, z, width, depth }, occupied)) {
        best = { ...spec, x, z };
        distance = d;
      }
    }
  }
  if (!best) throw Error("No free subgrid of this size");
  return best;
}

function allocation({ ref, ...spec }: Area): Allocation {
  const handle = ref.current;
  if (!handle) throw Error("IPP has not acknowledged the spatial attachment");
  return {
    ...spec,
    receipt: String(handle.attachment.id),
    world: storeWorld(handle.world),
  };
}

// These are live attachments in one room, never checkpointed world IDs.
// defineWorldActor serializes the whole placement and render operation.
export class WorldManager {
  private serial = 0;
  readonly positions = new Map<string, number[][]>();
  private byInstance = new Map<string, Area>();

  get areas() {
    return Array.from(this.byInstance.values());
  }
  describe() {
    return this.areas.map(allocation);
  }
  async apply(
    request: Message,
    ctx: Context,
    render: (areas: Area[]) => Promise<void>,
  ) {
    const { type, payload } = request.message;
    const sender = request.from.id;
    if (
      payload.connectTo != null &&
      !this.areas.some(
        (a) =>
          a.address === payload.connectTo && this.byInstance.get(sender) !== a,
      )
    )
      throw Error("Expected another live world instance as trace endpoint");
    if (type === "world.allocate") {
      if (this.byInstance.size >= 24) throw Error("Subgrid capacity reached");
      const owner = request.from.address;
      const saved = this.positions.get(owner)?.[0];
      const placement = place(
        saved
          ? { ...payload, x: saved[0], z: saved[1], allowFallback: true }
          : payload,
        this.areas,
        owner,
      );
      const serial = ++this.serial;
      const area: Area = {
        ...placement,
        id: `subgrid-${serial}`,
        address: `${ctx.address}/${serial}`,
        owner,
        ref: { current: null },
      };
      try {
        await render([...this.areas, area]);
        const grant = allocation(area);
        const instance = await ctx.call(
          String(ctx.options.instances),
          "instance.create",
          {
            grant,
            ownerId: sender,
          },
        );
        this.byInstance.set(String(instance.id), area);
        if (saved) this.positions.get(owner)?.shift();
        return grant;
      } catch (error) {
        const handle = area.ref.current;
        await render(this.areas);
        await handle?.closed;
        throw error;
      }
    }

    // The host stamps the instance identity. Never select by a caller-provided ID.
    const current = this.byInstance.get(sender);
    if (!current) throw Error("Unknown world instance");
    const others = this.areas.filter((area) => area !== current);
    if (type === "shelf.release") {
      const handle = current.ref.current;
      await render(others);
      this.byInstance.delete(sender);
      await handle?.closed;
      return { id: current.id };
    }
    let area: Area;
    if (type === "shelf.reposition") {
      const { x, z } = payload;
      if (
        typeof x !== "number" ||
        typeof z !== "number" ||
        !Number.isInteger(x) ||
        !Number.isInteger(z)
      )
        throw Error("Expected whole-cell coordinates");
      area = { ...current, x, z };
      // Crossing another shelf or the room edge is normal during a drag.
      if ((x === current.x && z === current.z) || !fits(area, others))
        return allocation(current);
    } else {
      area = { ...current, ...place(payload, others, current.owner, current) };
    }
    await render(this.areas.map((a) => (a === current ? area : a)));
    const grant = allocation(area);
    this.byInstance.set(sender, area);
    return grant;
  }
}
