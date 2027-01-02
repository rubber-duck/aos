import { message, type Context, type Message, type ObjectValue } from "@aos";
import { storeWorld, type WorldReference } from "@ipp";
import type {
  Allocation,
  FloorAnswer,
  FloorQueue,
  FloorState,
  FloorWait,
  FloorWork,
  Placement,
} from "@ipp/area";

declare const ippGrid: { palette: Record<string, string> };
const floorStates = ["busy", "attention", "error", "done", null];
// Chat shows what the host has seen of the agents. What other applications
// tell about their work is only a claim.
const observer = "/apps/chat";
const tint = { type: "string", pattern: "^#[0-9a-fA-F]{6}$" };
const coordinates: ObjectValue = {
  width: { type: "integer", minimum: 1, maximum: 32 },
  depth: { type: "integer", minimum: 1, maximum: 32 },
  elevation: { type: "number", minimum: 0.25, maximum: 12, multipleOf: 0.25 },
  color: tint,
  // Applications from before the line had one color still send this.
  connector: {},
  connectTo: { anyOf: [{ type: "string", maxLength: 512 }, { type: "null" }] },
  title: { type: "string", minLength: 1, maxLength: 10, pattern: "^[ -~]+$" },
  x: { type: "integer", minimum: -32, maximum: 31 },
  z: { type: "integer", minimum: -32, maximum: 31 },
  state: {
    enum: floorStates,
    description: "What the application is doing, shown by its floor",
  },
  work: {
    anyOf: [
      {
        type: "object",
        properties: {
          done: { type: "integer", minimum: 0 },
          running: { type: "boolean" },
          total: { type: "integer", minimum: 0 },
        },
        required: ["done"],
        additionalProperties: false,
      },
      { type: "null" },
    ],
    description: "The steps of the current work, in the front row of the floor",
  },
  waits: {
    type: "array",
    items: {
      type: "object",
      properties: {
        id: { type: "string" },
        column: { type: "integer", minimum: 0 },
        row: { type: "integer", minimum: 0 },
      },
      required: ["id", "column", "row"],
      additionalProperties: false,
    },
    description:
      "What waits for the user on the floor, the newest last, with the row in front of it",
  },
  queued: {
    anyOf: [
      {
        type: "object",
        properties: {
          count: { type: "integer", minimum: 0 },
          held: { type: "boolean" },
        },
        required: ["count"],
        additionalProperties: false,
      },
      { type: "null" },
    ],
    description:
      "The messages that wait for the application, at the right end of its floor",
  },
};
const answer = {
  type: "object",
  properties: {
    id: { type: "string" },
    no: { type: "boolean" },
    shell: { type: "boolean" },
  },
  required: ["id"],
  additionalProperties: false,
  description: "How the user answered what is not in `waits` any more",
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
    {
      ...coordinates,
      allowFallback: { type: "boolean" },
      restored: {
        type: "boolean",
        description: "The user has had it before, so it does not open again",
      },
    },
    ["width", "depth"],
  ),
  // These private actions accept only the Area's own actor as the sender.
  "area.configure": action(
    "Move, resize or decorate this Area",
    {
      ...coordinates,
      answer,
      allowFallback: { type: "boolean" },
      seen: {
        type: "boolean",
        description: "The user knows this state already",
      },
      folded: {
        type: "boolean",
        description: "What stands on it folds up, because the Area will close",
      },
    },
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
      at: {
        type: "object",
        additionalProperties: false,
        required: ["x", "z"],
        properties: { x: { type: "number" }, z: { type: "number" } },
        description:
          "Where the user's hand has it, between whole cells. It is only drawn there",
      },
    },
    ["x", "z"],
  ),
  "area.release": action("Close this Area and its temporary world", {}, []),
};

export type Rect = Pick<Placement, "x" | "z" | "width" | "depth">;
type Spot = Pick<Rect, "x" | "z">;
type Attachment = {
  world: WorldReference;
  attachment: { id: bigint };
  closed: Promise<void>;
};
/** What only the Shell knows about floors. */
export type Floor = {
  /** The address of an application, or of one Area. */
  address: string;
  /** The application that shows the agent it belongs to. */
  opener?: string;
  /** It has crashed, and its floor is what is left. */
  broken?: boolean;
};
export type Area = Omit<Placement, "work"> & {
  work: (FloorWork & { claimed: boolean }) | null;
  answer?: FloorAnswer;
  /** The one of `waits` that the user points at somewhere else. */
  called?: string;
  broken: boolean;
  /** When its floor has built up, as Date.now() counts. */
  builtAt: number;
  /** It stood here before, so it does not open. */
  restored: boolean;
  /** What stands on it has folded up. */
  folded: boolean;
  /** Its application never got it, so nothing of it is shown. */
  refused?: boolean;
  id: string;
  address: string;
  owner: string;
  /** The user is dragging it. This only shows and is not part of its state. */
  held: boolean;
  /** Where it is drawn while it is held, if not on its cells. */
  at?: Spot;
  /** How often its state was set. Setting the same one again shows it again. */
  said: number;
  /** The user has turned to it since. Only shows, like `held`. */
  seen: boolean;
  ref: { current: Attachment | null };
};

/** Who the assistant is with, which only the Shell knows. */
export type Guest = {
  /** The address of the Area that it works at, if there is one. */
  floor?: string;
  /** What the user looks at, as X and Z on the ground. */
  near: [number, number];
};
/** How many cells the assistant stands over along X and Z. */
const guestSize = 4;
/** Where the assistant is. */
export type Berth = {
  /** Its middle, on a corner of four cells. */
  x: number;
  z: number;
  /** How high what is below it is. */
  elevation: number;
  /** The address of the Area that it is at. */
  of?: string;
  /** The tiles that come out of the ground for it, beside those of the Area. */
  pad?: Rect & { elevation: number };
};

const berthCells = ({ x, z }: Berth): Rect => ({
  ...{ x: x - guestSize / 2, z: z - guestSize / 2 },
  ...{ width: guestSize, depth: guestSize },
});

/** How long the floor of an Area needs for something, in seconds. */
export type Times = {
  build(area: Rect): number;
  /** To grow out of the floor `before`. */
  grow(area: Rect, before: Rect): number;
  /** For what stands on it to fold up. */
  fold: number;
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

/**
 * Where to draw an Area that a hand has at `hand`: no further from its cells
 * than half of one, and never into another Area. Then it slides along that.
 */
function drawnAt(area: Rect, hand: Spot | undefined, others: Rect[]) {
  if (!hand) return;
  const near = (cell: number, at: number) =>
    Math.min(cell + 0.5, Math.max(cell - 0.5, at));
  const x = near(area.x, hand.x),
    z = near(area.z, hand.z);
  const { width, depth } = area;
  return [
    { x, z },
    { x, z: area.z },
    { x: area.x, z },
  ].find((spot) => fits({ ...spot, width, depth }, others));
}

/** What is `kept` is only taken if there is no other place. */
function place(
  p: ObjectValue,
  occupied: Rect[],
  owner: string,
  current?: Area,
  kept: Rect[] = [],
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
    p.color === undefined ? (current?.color ?? ippGrid.palette.line) : p.color;
  if (![width, depth].every((n) => Number.isInteger(n) && n >= 1 && n <= 32))
    throw Error("Area dimensions must be 1–32 whole cells");
  if (!Number.isInteger(4 * elevation) || elevation < 0.25 || elevation > 12)
    throw Error("Elevation must be 0.25–12 in quarter-cell steps");
  if (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color))
    throw Error("Expected a #RRGGBB color");
  const connectTo =
    p.connectTo === undefined ? (current?.connectTo ?? null) : p.connectTo;
  if (connectTo !== null && typeof connectTo !== "string")
    throw Error("Invalid owner");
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
    connectTo,
    state,
    work:
      p.work === undefined ? (current?.work ?? null) : (p.work as FloorWork),
    waits:
      p.waits === undefined ? (current?.waits ?? []) : (p.waits as FloorWait[]),
    queued:
      p.queued === undefined
        ? (current?.queued ?? null)
        : (p.queued as FloorQueue | null),
  };
  let preferredX = -width / 2,
    preferredZ = -depth / 2;
  if (current || p.x !== undefined || p.z !== undefined) {
    const x = number("x", current?.x),
      z = number("z", current?.z);
    if (!Number.isInteger(x) || !Number.isInteger(z))
      throw Error("Expected whole-cell coordinates");
    const others = p.allowFallback === true ? [...occupied, ...kept] : occupied;
    if (fits({ x, z, width, depth }, others)) return { ...spec, x, z };
    if (p.allowFallback !== true)
      throw Error("An Area needs a free, whole-cell position within the room");
    preferredX = x;
    preferredZ = z;
  }
  // Find the nearest free position, with a stable row-major tie break.
  const nearest = (others: Rect[]) => {
    let best: Placement | undefined,
      distance = Infinity;
    for (let z = -32; z + depth <= 32; z++) {
      for (let x = -32; x + width <= 32; x++) {
        const d = (x - preferredX) ** 2 + (z - preferredZ) ** 2;
        if (d < distance && fits({ x, z, width, depth }, others)) {
          best = { ...spec, x, z };
          distance = d;
        }
      }
    }
    return best;
  };
  const best = nearest([...occupied, ...kept]) ?? nearest(occupied);
  if (!best) throw Error("No free Area of this size");
  return best;
}

function placed({
  ref,
  held: _held,
  at: _at,
  said: _said,
  seen: _seen,
  answer: _answer,
  called: _called,
  broken: _broken,
  restored: _restored,
  folded: _folded,
  refused: _refused,
  work,
  ...spec
}: Area): Omit<Allocation, "foldSeconds"> {
  const handle = ref.current;
  if (!handle) throw Error("IPP has not acknowledged the spatial attachment");
  const { claimed: _claimed, ...steps } = work ?? {};
  return {
    ...spec,
    work: work && (steps as FloorWork),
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
  private known = new Map<string, { opener?: string; broken: boolean }>();
  /** Which owner a floor got from the Shell, by its id. */
  private openers = new Map<string, string>();
  private guest?: Guest;
  private berth?: Berth;

  constructor(private times: Times) {}

  get areas() {
    return Array.from(this.byActor.values());
  }
  private allocation = (area: Area): Allocation => ({
    ...placed(area),
    foldSeconds: this.times.fold,
  });
  private steps(work: FloorWork | null, owner: string): Area["work"] {
    return work && { ...work, claimed: owner !== observer };
  }
  /** The user turns to the floor at this address, or to none. */
  look(address?: string) {
    this.active = address;
    for (const [id, area] of this.byActor)
      if (area.address === address)
        this.byActor.set(id, { ...area, seen: true });
  }
  /** The user points at something that waits, but not on its floor. */
  call(address?: string, id?: string) {
    this.change((area) =>
      area.address === address || area.owner === address
        ? { ...area, called: id }
        : area.called === undefined
          ? area
          : { ...area, called: undefined },
    );
  }
  /** All that the Shell knows of floors. Any other one stays as it is. */
  know(floors: Floor[]) {
    this.known = new Map(
      floors.map(({ address, opener, broken = false }) => [
        address,
        { opener, broken },
      ]),
    );
    this.change((area) => this.owned(area));
  }
  // A floor belongs to the one of the agent that opened it, unless its
  // application has chosen another one. What the Shell says of a single floor
  // comes before both.
  private owned(area: Area): Area {
    const single = this.known.get(area.address);
    const known = single ?? this.known.get(area.owner);
    if (!known) return area;
    const { opener, broken } = known;
    const from = this.openers.get(area.id);
    const own = !single && area.connectTo !== null && area.connectTo !== from;
    const owner = opener
      ? this.areas.find((a) => a.owner === opener && a.id !== area.id)
      : undefined;
    const connectTo = own ? area.connectTo : (owner?.address ?? null);
    if (!own) {
      if (connectTo) this.openers.set(area.id, connectTo);
      else this.openers.delete(area.id);
    }
    return connectTo === area.connectTo && broken === area.broken
      ? area
      : { ...area, connectTo, broken };
  }
  /** The assistant comes, goes to another floor, or leaves. */
  invite(guest?: Guest) {
    this.guest = guest;
  }
  /**
   * Where the assistant is among these Areas. A floor that is free to choose its
   * place leaves these cells alone. The user and an exact place can take them,
   * and then it goes to the next free one. It stays where it is for as long as
   * that is right.
   */
  berthIn(areas: Area[]) {
    this.berth = this.guest && this.berthOf(this.guest, areas, this.berth);
    return this.berth;
  }
  private berthOf(
    guest: Guest,
    areas: Area[],
    last?: Berth,
  ): Berth | undefined {
    const cells = (x: number, z: number): Rect => ({
      ...{ x, z, width: guestSize, depth: guestSize },
    });
    const middle = ({ x, z }: Rect): Spot => ({
      ...{ x: x + guestSize / 2, z: z + guestSize / 2 },
    });
    const host = areas.find(({ address }) => address === guest.floor);
    if (host) {
      // A floor that is full grows by a few rows, at its front.
      const { x, z, width, depth, elevation, address, held } = host;
      const front = z + depth - guestSize;
      const sides = [cells(x + width, front), cells(x - guestSize, front)];
      if (last?.of === address && last.x < x) sides.reverse();
      const pad = sides.find((side) => fits(side, areas));
      if (pad)
        return {
          ...middle(pad),
          elevation,
          of: address,
          // While the user holds the floor, it only follows.
          ...(!held && { pad: { ...pad, elevation } }),
        };
    }
    const near: Spot = host
      ? { x: host.x + host.width + 2, z: host.z + host.depth - 2 }
      : { x: guest.near[0], z: guest.near[1] };
    const stays = (at?: Berth) =>
      at && !at.pad && at.of === host?.address && fits(berthCells(at), areas);
    if (stays(last)) return last;
    let best: Spot | undefined,
      least = Infinity;
    for (let z = -32; z + guestSize <= 32; z++)
      for (let x = -32; x + guestSize <= 32; x++) {
        const spot = middle(cells(x, z));
        const far = (spot.x - near.x) ** 2 + (spot.z - near.z) ** 2;
        if (far < least && fits(cells(x, z), areas))
          [best, least] = [spot, far];
      }
    if (!best) return undefined;
    return { ...best, elevation: 0, ...(host && { of: host.address }) };
  }
  private change(to: (area: Area) => Area) {
    for (const [id, area] of this.byActor) this.byActor.set(id, to(area));
  }
  describe() {
    return this.areas.map(this.allocation);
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
      throw Error("Expected another live Area as its owner");
    if (type === "world.allocate") {
      const owner = request.from.address;
      const saved = this.positions.get(owner)?.[0];
      const placement = place(
        saved
          ? { ...payload, x: saved[0], z: saved[1], allowFallback: true }
          : payload,
        this.areas,
        owner,
        undefined,
        // What comes back stands where the user has left it.
        saved || payload.restored === true || !this.berth
          ? []
          : [berthCells(this.berth)],
      );
      const serial = ++this.serial;
      let area: Area = {
        ...placement,
        work: this.steps(placement.work, owner),
        broken: false,
        id: `area-${serial}`,
        address: `${ctx.address}/${serial}`,
        owner,
        held: false,
        said: 0,
        seen: false,
        ref: { current: null },
        builtAt: 0,
        restored: !!saved || payload.restored === true,
        folded: false,
      };
      area = this.owned(area);
      try {
        await render([...this.areas, area]);
        area.builtAt =
          Date.now() + (area.restored ? 0 : 1000 * this.times.build(area));
        const grant = this.allocation(area);
        const actor = await ctx.call(String(ctx.options.areas), "area.create", {
          grant,
          ownerId: sender,
        });
        this.byActor.set(String(actor.id), area);
        // It can be the one that others belong to.
        this.change((other) => this.owned(other));
        if (saved) this.positions.get(owner)?.shift();
        return grant;
      } catch (error) {
        const handle = area.ref.current;
        area.refused = true;
        this.openers.delete(area.id);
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
      // Whatever belonged to it stays, without a line to it.
      const left = others.map((area) =>
        area.connectTo === current.address
          ? { ...area, connectTo: null }
          : area,
      );
      await render(left);
      this.byActor.delete(sender);
      this.openers.delete(current.id);
      const loose = new Map(left.map((area) => [area.id, area]));
      this.change((area) => loose.get(area.id) ?? area);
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
      area.at = held ? drawnAt(area, payload.at as Spot, others) : undefined;
      if (
        area.x === current.x &&
        area.z === current.z &&
        held === current.held &&
        area.at?.x === current.at?.x &&
        area.at?.z === current.at?.z
      )
        return this.allocation(current);
    } else {
      const placement = place(payload, others, current.owner, current);
      area = {
        ...current,
        ...placement,
        work: this.steps(placement.work, current.owner),
        answer: payload.answer as FloorAnswer | undefined,
        folded: payload.folded === true || current.folded,
      };
      if (payload.state !== undefined) area.said++;
      const known = new Set(current.waits.map(({ id }) => id));
      const asks = area.waits.some(({ id }) => !known.has(id));
      if (payload.state !== undefined || asks)
        area.seen = current.address === this.active;
      if (payload.seen === true) area.seen = true;
    }
    await render(this.areas.map((a) => (a === current ? area : a)));
    if (area.width > current.width || area.depth > current.depth)
      area.builtAt = Date.now() + 1000 * this.times.grow(area, current);
    const grant = this.allocation(area);
    this.byActor.set(sender, area);
    return grant;
  }
}
