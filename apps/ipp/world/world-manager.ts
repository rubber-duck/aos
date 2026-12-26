import { message, type Context, type Message, type ObjectValue } from "@aos";
import { storeWorld, type WorldReference } from "@ipp";
import type { Allocation, FloorState, Placement } from "@ipp/area";

declare const ippGrid: { palette: Record<string, string> };
const floorStates = ["busy", "attention", "error", "done", null];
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
  state: {
    enum: floorStates,
    description: "What the application is doing, shown by its floor",
  },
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
    "Open an Area: a floor in the World with an IPP world of its own",
    { ...coordinates, allowFallback: { type: "boolean" } },
    ["width", "depth"],
  ),
  // These private actions accept only the Area's own actor as the sender.
  "area.configure": action(
    "Move, resize or decorate this Area",
    { ...coordinates, allowFallback: { type: "boolean" } },
    [],
  ),
  "area.reposition": action(
    "Apply a user drag if the destination is free",
    {
      x: { type: "integer" },
      z: { type: "integer" },
      held: {
        type: "boolean",
        description: "The user still holds the Area",
      },
    },
    ["x", "z"],
  ),
  "area.release": action("Close this Area and its temporary world", {}, []),
};

export type Rect = Pick<Placement, "x" | "z" | "width" | "depth">;
type Attachment = {
  world: WorldReference;
  attachment: { id: bigint };
  closed: Promise<void>;
};
export type Area = Placement & {
  /** When its floor has built up, as Date.now() counts. */
  builtAt: number;
  id: string;
  address: string;
  owner: string;
  /** The user is dragging it. This only shows and is not part of its state. */
  held: boolean;
  /** How often its state was set. Setting the same one again shows it again. */
  said: number;
  /** The user has turned to it since. Only shows, like `held`. */
  seen: boolean;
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
    throw Error("Area dimensions must be 1–32 whole cells");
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
    throw Error("Expected a short Area title");
  const state = (
    p.state === undefined ? (current?.state ?? null) : p.state
  ) as FloorState | null;
  if (!floorStates.includes(state)) throw Error("Unknown floor state");
  const spec = {
    width,
    depth,
    elevation,
    color,
    title,
    connector,
    connectTo,
    state,
  };
  let preferredX = -width / 2,
    preferredZ = -depth / 2;
  if (current || p.x !== undefined || p.z !== undefined) {
    const x = number("x", current?.x),
      z = number("z", current?.z);
    if (!Number.isInteger(x) || !Number.isInteger(z))
      throw Error("Expected whole-cell coordinates");
    if (fits({ x, z, width, depth }, occupied)) return { ...spec, x, z };
    if (p.allowFallback !== true)
      throw Error("An Area needs a free, whole-cell position within the room");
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
  if (!best) throw Error("No free Area of this size");
  return best;
}

function allocation({
  ref,
  held: _held,
  said: _said,
  seen: _seen,
  ...spec
}: Area): Allocation {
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
  private byActor = new Map<string, Area>();
  private active?: string;

  constructor(private buildSeconds: (area: Placement) => number) {}

  get areas() {
    return Array.from(this.byActor.values());
  }
  /** The user turns to the floor at this address, or to none. */
  look(address?: string) {
    this.active = address;
    for (const [id, area] of this.byActor)
      if (area.address === address)
        this.byActor.set(id, { ...area, seen: true });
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
          a.address === payload.connectTo && this.byActor.get(sender) !== a,
      )
    )
      throw Error("Expected another live Area as trace endpoint");
    if (type === "world.allocate") {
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
        id: `area-${serial}`,
        address: `${ctx.address}/${serial}`,
        owner,
        held: false,
        said: 0,
        seen: false,
        ref: { current: null },
        builtAt: 0,
      };
      try {
        await render([...this.areas, area]);
        area.builtAt = Date.now() + 1000 * this.buildSeconds(area);
        const grant = allocation(area);
        const actor = await ctx.call(String(ctx.options.areas), "area.create", {
          grant,
          ownerId: sender,
        });
        this.byActor.set(String(actor.id), area);
        if (saved) this.positions.get(owner)?.shift();
        return grant;
      } catch (error) {
        const handle = area.ref.current;
        await render(this.areas);
        await handle?.closed;
        throw error;
      }
    }

    // The host stamps the Area actor's identity. Never select by a caller-provided ID.
    const current = this.byActor.get(sender);
    if (!current) throw Error("Unknown Area");
    const others = this.areas.filter((area) => area !== current);
    if (type === "area.release") {
      const handle = current.ref.current;
      await render(others);
      this.byActor.delete(sender);
      await handle?.closed;
      return { id: current.id };
    }
    let area: Area;
    if (type === "area.reposition") {
      const { x, z } = payload;
      if (
        typeof x !== "number" ||
        typeof z !== "number" ||
        !Number.isInteger(x) ||
        !Number.isInteger(z)
      )
        throw Error("Expected whole-cell coordinates");
      const held = payload.held === true;
      area = { ...current, x, z, held };
      // Crossing another Area or the room edge is normal during a drag.
      if (!fits(area, others)) area = { ...current, held };
      if (area.x === current.x && area.z === current.z && held === current.held)
        return allocation(current);
    } else {
      area = { ...current, ...place(payload, others, current.owner, current) };
      if (payload.state !== undefined) {
        area.said++;
        area.seen = current.address === this.active;
      }
    }
    await render(this.areas.map((a) => (a === current ? area : a)));
    const grant = allocation(area);
    this.byActor.set(sender, area);
    return grant;
  }
}
