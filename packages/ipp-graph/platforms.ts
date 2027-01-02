// Places a graph on the World's floor as a flight of steps. Everything here
// counts in units. A tile has two of them, and it is as large as one of the
// floor, or a half, a quarter and so on when the graph is too large for that.
// Whatever stands here covers whole tiles, so a graph stands on the grid of the
// World and not on one of its own. Heights are quarters of a unit.
import {
  byId,
  chosenOrder,
  type Platform,
  type Relations,
  bandsOf,
} from "./bands";
import { cut, type Face, type Letters, widthOf as spaceOf } from "@ipp/letters";
import type { Placed } from "./layout";
import type { Edge, Topology } from "./model";

/** The lowest view that has to show every name: the World's home view. */
export const spatialView = { yaw: 17, pitch: 24 };
const sight = Math.tan((spatialView.pitch * Math.PI) / 180);

/** The size of names, in units. */
export const nameSize = 0.8;
/** How a link says what it is for. */
export const captionLetters = { size: 0.5, face: "text" } as const;
/** The size of the name of a tray. */
export const trayName = 0.66;
/** A name on a tray and a caption are at most this wide. */
const longest = 10;
/** How many units a tile has along X and Z. */
export const tile = 2;
const snap = (n: number, step: number) => Math.ceil((n - 1e-6) / step) * step;
/** Up to the next whole tile. */
const tiles = (n: number) => snap(n, tile);
/**
 * Whatever is higher than the floor is a stack of tiles, and each of them is
 * half as high as it is wide.
 */
export const layer = tile / 2;
/** Up to the next whole layer. */
const layers = (n: number) => snap(n, layer);
// The bottom of a name on the front of a tray, from one unit below its top.
const foot = 0.2;
/** From one line of a name to the next, for letters of the size 1. */
export const lineHeight = 0.92;
/** How far the top of a block stays below the next level. */
export const lip = 0.0625;
/** How far tiles, steps and blocks stay inside of their units on each side. */
export const inset = 0.04;
/** From the middle of a link to its edge. */
export const linkReach = 0.15;

/** Long names end in dots. */
export const shorten = (text: string, size = trayName, face: Face = "name") =>
  cut(text, { size, face }, longest);
export const textWidth = (text: string, size = nameSize, face: Face = "name") =>
  spaceOf(text, { size, face });
/** What a link says, and how wide that is. */
export const captionOf = (text: string) =>
  shorten(text, captionLetters.size, captionLetters.face);
export const captionWidth = (text: string) => spaceOf(text, captionLetters);
/** A name on lines that fit on a block, broken where it has a gap. */
function wrap(text: string, fits: (line: string) => boolean) {
  const parts = text.split(/(?<=\S)(?=\s+\S)|(?<=\w[-_/.:])(?=\w)/);
  const lines = [""];
  for (const part of parts) {
    const line = lines[lines.length - 1] + part;
    if (fits(line.trim()) || !lines[lines.length - 1])
      lines[lines.length - 1] = line.trimStart();
    else lines.push(part.trimStart());
  }
  return lines;
}
/** Names have at most this many lines, and end in dots after that. */
const mostLines = 3;
/** The lines of the name on the front of a block. */
export function nameLines(node: Placed): string[] {
  const all = wrap(node.label, fitsOn(node));
  const lines = all.slice(0, node.lines ?? 1);
  const last = lines.length - 1;
  const letters: Letters = { size: labelSize(node), face: "name" };
  return lines.map((line, i) =>
    // The rest of a name that is too long is only hinted at.
    i === last && all.length > lines.length
      ? cut(all.slice(i).join(" "), letters, roomOn(node))
      : cut(line, letters, roomOn(node)),
  );
}
/** How wide a line on a block can be. */
const roomOn = (node: Placed) => widthOf(node) - 0.32;
const fitsOn = (node: Placed) => (line: string) =>
  textWidth(line, labelSize(node)) <= roomOn(node);
/** How much space a placement leaves. The fit goes from roomy to tight. */
export type Room = {
  /** Units between two nodes in a row. */
  gap: number;
  /** Units of tiles in front of a row, where links run. */
  lane: number;
  /** Units behind the last row of a platform. */
  back: number;
  /** How much each row is higher than the one in front of it. */
  rise: number;
  /** Units between two rows of platforms, and between their neighbors. */
  street: number;
  avenue: number;
  /** Units on both sides of the outer nodes. */
  margin: number;
  /** Keep streets in sight, for links between whole platforms. */
  open: boolean;
  /** Leave space for the captions of links between neighbors. */
  captions: boolean;
  /** Follow the direction of the graph. Otherwise fill rows like text. */
  upright: boolean;
  /** Ranks along X may continue in front if they are too wide together. */
  wrap?: boolean;
  /** Everything stands on the floor. */
  flat: boolean;
};

export type Block = {
  node: Placed;
  x: number;
  z: number;
  w: number;
  d: number;
  /** The level it stands on, and its height. */
  y: number;
  h: number;
};
export type Slab = {
  id: string;
  kind: "street" | "deck" | "tray" | "row";
  x: number;
  z: number;
  w: number;
  d: number;
  /** From its foot to its surface. */
  low: number;
  high: number;
  label: string;
};
export type Plan = {
  width: number;
  depth: number;
  height: number;
  blocks: Block[];
  slabs: Slab[];
  /** The area of each platform, in the order of the layers. */
  platforms: Slab[];
  /** Nodes and groups in the order they were placed in. */
  order: string[];
};

type Seat = { node: Placed; x: number; w: number; h: number };
type Row = { seats: Seat[]; w: number; h: number; d: number };
// Rows are listed from the back to the front.
type Tray = { id: string; title: string; rows: Row[]; w: number; d: number };
type Tier = { trays: Tray[]; w: number; d: number };
type Option = { tiers: Tier[]; w: number; d: number };
type Gap = (a: Placed, b: Placed) => number;

/** How wide and how deep a node is, in units: 2 × 2, 3 × 2 or 4 × 3 tiles. */
const spans = { small: [4, 4], medium: [6, 4], large: [8, 6] };
// Letters get smaller until the longest word of a graph fits.
const labels = {
  small: [0.7, 0.62, 0.56],
  medium: [nameSize, 0.7, 0.62, 0.56],
  large: [1, 0.9, nameSize, 0.7],
};
// How high the block itself is, for names on one line, on two and on three.
const heights = {
  small: [1, 1.5, 2],
  medium: [1.25, 2, 2.75],
  large: [1.5, 2.5, 3.5],
};
/** Its size, which is one less where a graph has to save space. */
function sizeOf({ nodeSize = "medium", compact }: Placed) {
  if (!compact) return nodeSize;
  return nodeSize === "large" ? "medium" : "small";
}
export const widthOf = (node: Placed) => spans[sizeOf(node)][0];
export const depthOf = (node: Placed) => spans[sizeOf(node)][1];
export const labelSize = (node: Placed) =>
  labels[sizeOf(node)][node.finer ?? 0];
export const bodyHeight = (node: Placed) =>
  heights[sizeOf(node)][(node.lines ?? 1) - 1];
/**
 * The space that a figure has on its block, in units: how high it can be, and
 * how far it reaches from the middle to each side and to the front and the back.
 * A figure counts in cells, which are as large as its block allows, see solid.js.
 */
export function figureSize(node: Placed) {
  if (!node.figure) return { high: 0, half: 0, deep: 0 };
  const cell = Math.min(widthOf(node), 1.25 * depthOf(node)) / 12;
  return { high: snap(7 * cell, 0.25), half: 5 * cell, deep: 4 * cell };
}
function heightOf(node: Placed) {
  return bodyHeight(node) + figureSize(node).high;
}

/** How the names look, for each size a node can ask for. */
export type Lines = Map<string, { count: number; finer: number }>;
/**
 * All blocks of a graph are equally high. If one name needs a second line, there
 * is space for one on all of them. That stays so when the name gets shorter:
 * otherwise a number that goes up and down would move everything each time.
 */
export function setLines(
  nodes: Placed[],
  compact: boolean,
  before?: Lines,
): Lines {
  const all: Lines = new Map(before);
  const wordy = (node: Placed) =>
    wrap(node.label, () => false).some((word) => !fitsOn(node)(word));
  for (const node of nodes) {
    node.compact = compact;
    const size = sizeOf(node);
    const { count, finer } = all.get(size) ?? { count: 1, finer: 0 };
    node.finer = finer;
    while (node.finer < labels[size].length - 1 && wordy(node)) node.finer++;
    all.set(size, { count, finer: node.finer });
  }
  for (const node of nodes) {
    const size = sizeOf(node);
    const { count, finer } = all.get(size) ?? { count: 1, finer: 0 };
    node.finer = finer;
    const own = Math.min(mostLines, wrap(node.label, fitsOn(node)).length);
    all.set(size, { count: Math.max(count, own), finer });
  }
  for (const node of nodes) node.lines = all.get(sizeOf(node))?.count;
  return all;
}

// Fill rows like lines of text.
function fill(nodes: Placed[], limit: number, gap: Gap): Row[] {
  const rows: Row[] = [];
  let row: Row | undefined;
  for (const node of nodes) {
    const w = widthOf(node),
      d = depthOf(node),
      h = heightOf(node);
    const last = row?.seats.at(-1);
    const x = last && row ? row.w + gap(last.node, node) : 0;
    if (!row || (last && x + w > limit)) {
      row = { seats: [{ node, x: 0, w, h }], w, h, d };
      rows.push(row);
    } else {
      row.seats.push({ node, x, w, h });
      row.w = x + w;
      row.h = Math.max(row.h, h);
      row.d = Math.max(row.d, d);
    }
  }
  return rows;
}

/**
 * What a block hides: a wide part with its name and a narrow one above. Each
 * reaches from `near` to `far` behind the front of the block.
 */
export function solids(node: Placed) {
  const w = widthOf(node),
    d = depthOf(node),
    body = bodyHeight(node);
  const { high, half, deep } = figureSize(node);
  const all = [{ x: 0, w, near: 0, far: d, top: body - lip }];
  if (!high) return all;
  const [x, near] = [w / 2 - half, d / 2 - deep];
  all.push({
    ...{ x, w: 2 * half, near, far: near + 2 * deep },
    top: body + high - lip,
  });
  return all;
}
/** Units in front of each row, from the back to the front. */
function lanes(rows: Row[], room: Room, front: number) {
  return rows.map((row, i) => {
    const before = rows[i + 1];
    if (!before) return front;
    // On a flat floor only distance keeps the names behind a row in sight.
    const clear = room.flat
      ? Math.max(
          ...before.seats.flatMap(({ node }) =>
            solids(node).map(
              ({ top, far }) => (top - rowFoot(row)) / sight + far,
            ),
          ),
        ) - before.d
      : 0;
    return tiles(Math.max(room.lane, clear));
  });
}
/** Where the lowest name in a row begins. */
function rowFoot(row: Row) {
  const low = ({ node }: Seat) => {
    const down = (((node.lines ?? 1) - 1) * lineHeight) / 2 + 0.45;
    return (bodyHeight(node) - lip) / 2 - down * labelSize(node);
  };
  return Math.min(...row.seats.map(low));
}
function rowsDepth(rows: Row[], room: Room, front: number, back: number) {
  return lanes(rows, room, front).reduce(
    (sum, n, i) => sum + n + rows[i].d,
    tiles(back),
  );
}

// Every way to stand a group on its tray, from one row to many, each as narrow
// as it can be.
function trayOptions(
  id: string,
  title: string,
  nodes: Placed[],
  room: Room,
  gap: Gap,
  serial: boolean,
): Tray[] {
  const widths = nodes.map(widthOf);
  const widest = Math.max(...widths);
  const outer = Math.max(
    0,
    // Links to a whole platform end on its front, beside the name.
    textWidth(shorten(title), trayName) + 0.36 + (room.open ? tile : 0),
  );
  const tray = (rows: Row[]) => ({
    id,
    title,
    rows,
    w: tiles(
      Math.max(outer, Math.max(...rows.map((r) => r.w)) + 2 * room.margin),
    ),
    d: rowsDepth(rows, room, room.lane, room.back),
  });
  if (serial && room.upright) return [tray(fill(nodes, widest, gap))];
  const options: Tray[] = [];
  let most = Infinity;
  const full = fill(nodes, Infinity, gap)[0].w;
  for (let count = 1; count <= nodes.length && most > 1; count++) {
    let low = widest,
      high = full;
    while (low < high) {
      const mid = tile * Math.floor((low + high) / 2 / tile);
      if (fill(nodes, mid, gap).length <= count) high = mid;
      else low = mid + tile;
    }
    const rows = fill(nodes, low, gap);
    const option = tray(rows);
    const last = options.at(-1);
    if (!last || option.w < last.w) options.push(option);
    if (low === widest) most = 1;
  }
  return options;
}

// The flattest way to stand the trays of a platform in a width.
function platformOption(trays: Tray[][], limit: number): Option | undefined {
  let best: Option | undefined;
  const most = Math.max(...trays.map((options) => options.length));
  for (let level = 0; level < most; level++) {
    const tiers: Tier[] = [];
    for (const options of trays) {
      const tray = options[Math.min(level, options.length - 1)];
      const tier = tiers.at(-1);
      if (tier && tier.w + tile + tray.w <= limit) {
        tier.trays.push(tray);
        tier.w += tile + tray.w;
        tier.d = Math.max(tier.d, tray.d);
      } else tiers.push({ trays: [tray], w: tray.w, d: tray.d });
    }
    const w = Math.max(...tiers.map((s) => s.w));
    const d = tiers.reduce((sum, s) => sum + s.d, 0);
    if (w > limit) continue;
    if (!best || d < best.d || (d === best.d && w < best.w))
      best = { tiers, w, d };
  }
  return best;
}

type Options = {
  platform: Platform;
  at: (width: number) => Option | undefined;
};
// Give the platforms of a band the widths that make the band as shallow as
// possible. A band that is too wide continues in front, like a line of text.
function bandOptions(
  band: Options[],
  width: number,
  room: Room,
): { platform: Platform; option: Option }[][] | undefined {
  const choices = band.map(({ platform, at }) => {
    const options: Option[] = [];
    for (let w = tile; w <= width; w += tile) {
      const option = at(w);
      const last = options.at(-1);
      if (option && (!last || option.d < last.d)) options.push(option);
    }
    return { platform, options };
  });
  if (choices.some(({ options }) => !options.length)) return;
  const total = (list: Option[]) =>
    list.reduce((sum, o) => sum + o.w, room.avenue * (list.length - 1));
  const depths = [
    ...new Set(choices.flatMap(({ options }) => options.map((o) => o.d))),
  ].sort((a, b) => a - b);
  for (const depth of depths) {
    const chosen = choices.map(({ options }) =>
      options.find((o) => o.d <= depth),
    );
    if (chosen.every((o) => o !== undefined) && total(chosen) <= width)
      return [
        choices.map(({ platform }, i) => ({ platform, option: chosen[i] })),
      ];
  }
  const lines: Options[][] = [];
  let used = 0;
  for (const [i, { options }] of choices.entries()) {
    const { w } = options[0];
    if (!lines.length || used + room.avenue + w > width) {
      lines.push([]);
      used = w;
    } else used += room.avenue + w;
    lines.at(-1)?.push(band[i]);
  }
  return lines.flatMap((line) => bandOptions(line, width, room) ?? []);
}

type Span = { x: number; w: number };
type Occluder = Span & { t: number; top: number };
function occluders({ node, x, z, y }: Block): Occluder[] {
  return solids(node).map((s) => ({
    ...{ x: x + s.x, w: s.w, t: z + s.far, top: y + s.top },
  }));
}
/**
 * The lowest level at a distance `t` that everything in front leaves in sight,
 * for something in a `span`. The view comes from the right, by up to 24 degrees,
 * so what is in front also hides things to its left.
 */
function clear(blocks: Occluder[], t: number, span?: Span) {
  return blocks.reduce((most, o) => {
    const far = t - o.t;
    const beside =
      span &&
      (o.x + o.w + 0.5 <= span.x || o.x - 0.5 - 0.45 * far >= span.x + span.w);
    return beside ? most : Math.max(most, o.top - sight * far);
  }, -Infinity);
}

// Turns options into places. `t` runs from the front edge to the back, so
// that a step only ever depends on what stands in front of it.
class Builder {
  blocks: Block[] = [];
  slabs: Slab[] = [];
  /** The highest surface so far. */
  level = 0;
  constructor(private room: Room) {}

  get occluders(): Occluder[] {
    return this.blocks.flatMap(occluders);
  }
  slab(slab: Slab) {
    if (slab.high > slab.low) this.slabs.push(slab);
    this.level = Math.max(this.level, slab.high);
  }
  /** Stands rows in an area, one step after the other. Returns the last level. */
  rows(
    { id, rows }: { id: string; rows: Row[] },
    area: { x: number; z: number; w: number; d: number },
    level: number,
    lane: number,
    before: Occluder[],
    centered?: number,
  ) {
    const { room } = this;
    const deep = lanes(rows, room, lane);
    const seen = [...before];
    let t = area.z;
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      const plane = t + deep[i];
      const left =
        centered === undefined
          ? room.margin
          : tile * Math.floor((centered - row.w) / 2 / tile);
      if (i < rows.length - 1 && !room.flat) {
        const need =
          clear(seen, plane, { x: area.x + left, w: row.w }) - rowFoot(row);
        const high = layers(Math.max(level + room.rise, need));
        const d = area.z + area.d - t;
        const step = {
          ...area,
          id: `${id}/${i}`,
          kind: "row" as const,
          label: "",
        };
        this.slab({ ...step, z: t, d, low: level, high });
        level = high;
      }
      for (const { node, x, w, h } of row.seats) {
        const at = { x: area.x + left + x, z: plane, y: level };
        const block = { node, ...at, w, h, d: depthOf(node) };
        this.blocks.push(block);
        seen.push(...occluders(block));
      }
      t = plane + row.d;
    }
    return level;
  }
  /** Stands a platform on the level `base`. `front` is what may hide it. */
  platform(
    { platform, option }: { platform: Platform; option: Option },
    x: number,
    z: number,
    base: number,
    front: Occluder[],
  ): Slab {
    const { room } = this;
    const { tiers, w, d } = option;
    const parts = tiers.reduce((sum, s) => sum + s.trays.length, 0);
    // Trays that belong together share a low deck.
    const low = parts > 1 ? base + layer : base;
    const { id, label } = platform;
    const deck: Slab = {
      id,
      kind: "deck",
      x,
      z,
      w,
      d,
      low: base,
      high: low,
      label,
    };
    this.slab(deck);
    let t = z,
      before = front;
    // How high the trays in front reach, by their place.
    const reached: (Span & { level: number })[] = [];
    for (const tier of [...tiers].reverse()) {
      const first = this.blocks.length;
      const levels: typeof reached = [];
      let left = x,
        extra = w - tier.w;
      for (const [i, tray] of tier.trays.entries()) {
        const more = tiles(extra / (tier.trays.length - i));
        extra -= more;
        const area = { x: left, z: t, w: tray.w + more, d: tier.d };
        const level = reached
          .filter((r) => r.x < left + area.w && left < r.x + r.w)
          .reduce((most, r) => Math.max(most, r.level), low);
        const need = clear(before, t, area) - foot + 1;
        // The surface in front must not hide the name either.
        const over = reached.length ? level + 0.75 : low;
        const high = low + layers(Math.max(1, over - low, need - low));
        const slab = {
          id: `${id}/${tray.id}`,
          kind: "tray" as const,
          label: tray.title,
        };
        this.slab({ ...slab, ...area, low, high });
        const rows = { id: slab.id, rows: tray.rows };
        const last = this.rows(rows, area, high, room.lane, before);
        levels.push({ x: left, w: area.w, level: last });
        left += area.w + tile;
      }
      reached.push(...levels);
      before = [...before, ...this.blocks.slice(first).flatMap(occluders)];
      t += tier.d;
    }
    return deck;
  }
  /** The finished plan, with Z towards the viewer. */
  finish(
    width: number,
    depth: number,
    platforms: Slab[],
    order: string[],
  ): Plan {
    const turn = <T extends { z: number }>(item: T, d: number) => ({
      ...item,
      z: depth - item.z - d,
    });
    return {
      width,
      depth,
      height: Math.max(0, ...this.blocks.map((b) => b.y + b.h)),
      blocks: this.blocks.map((b) => turn(b, b.d)),
      slabs: this.slabs.map((s) => turn(s, s.d)),
      platforms: platforms.map((s) => turn(s, s.d)),
      order,
    };
  }
}

function captionGap(edges: Edge[], room: Room): Gap {
  if (!room.captions) return () => room.gap;
  const words = new Map<string, number>();
  for (const { source, target, label } of edges)
    if (label)
      for (const key of [`${source}\n${target}`, `${target}\n${source}`])
        words.set(
          key,
          Math.max(
            words.get(key) ?? 0,
            tiles(captionWidth(captionOf(label)) + 0.7),
          ),
        );
  return (a, b) => Math.max(room.gap, words.get(`${a.id}\n${b.id}`) ?? 0);
}

/** Platforms with their groups, or undefined if there is not enough space. */
export function placePlatforms(
  platforms: Platform[],
  relations: Relations,
  graph: Topology,
  hubs: Set<string>,
  around: Room,
  [width, height, depth]: number[],
): Plan | undefined {
  const room = {
    ...around,
    street: tiles(around.street),
    avenue: tiles(around.avenue),
  };
  const labels = new Map(graph.groups.map((g) => [g.id, g.label]));
  const order = new Map(graph.layout?.order?.map((id, i) => [id, i]));
  const gap = captionGap(graph.edges, room);
  const placed: string[] = [];
  const { degree, children } = relations;
  const upright = graph.direction !== "LR" && graph.direction !== "RL";
  const traysOf = (platform: Platform) => {
    const modules = new Map<string, Placed[]>();
    for (const n of platform.members)
      modules.set(n.group, [...(modules.get(n.group) ?? []), n]);
    const has = (nodes: Placed[]) => Number(nodes.some((n) => hubs.has(n.id)));
    return Array.from(modules, ([id, nodes]) => {
      nodes.sort(
        (a, b) =>
          chosenOrder(order, a, b) ||
          Number(hubs.has(b.id)) - Number(hubs.has(a.id)) ||
          a.row - b.row ||
          (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) ||
          byId(a, b),
      );
      const serial =
        upright &&
        nodes.length > 1 &&
        nodes.every(
          (n, i) => !i || children.get(nodes[i - 1].id)?.has(n.id) === true,
        );
      const title =
        modules.size === 1 ? platform.label : (labels.get(id) ?? "");
      return { id, nodes, serial, title };
    })
      .sort(
        (a, b) =>
          chosenOrder(order, a, b) ||
          has(b.nodes) - has(a.nodes) ||
          b.nodes.length - a.nodes.length ||
          byId(a, b),
      )
      .map((t) => {
        placed.push(t.id, ...t.nodes.map((n) => n.id));
        return trayOptions(t.id, t.title, t.nodes, room, gap, t.serial);
      });
  };
  const side = room.open ? tile : 0;
  const bands = [];
  for (const band of bandsOf(platforms, relations, graph)) {
    const lines = bandOptions(
      band.map((platform) => {
        const trays = traysOf(platform);
        return {
          platform,
          at: (w: number) => platformOption(trays, w),
        };
      }),
      width - 2 * side,
      room,
    );
    if (!lines) return;
    bands.push(...lines);
  }
  const spans = bands.map((line) =>
    line.reduce((sum, p) => sum + p.option.w, room.avenue * (line.length - 1)),
  );
  const wide = Math.max(...spans) + 2 * side;
  const deep = bands.reduce(
    (sum, line) => sum + Math.max(...line.map((p) => p.option.d)),
    room.street * (bands.length - (room.open ? 0 : 1)),
  );
  if (wide > width || deep > depth) return;
  const builder = new Builder(room);
  const places = new Map<string, Slab>();
  let t = 0,
    base = 0;
  for (let i = bands.length - 1; i >= 0; i--) {
    const line = bands[i];
    const front = i === bands.length - 1;
    const d = Math.max(...line.map((p) => p.option.d));
    const street = front && !room.open ? 0 : room.street;
    const seen = builder.occluders;
    if (!front) {
      const need = clear(seen, t + street) - foot;
      const open = room.open ? clear(seen, t + street / 2) : 0;
      base = layers(Math.max(builder.level, need, open));
      builder.slab({
        id: `street-${i}`,
        kind: "street",
        label: "",
        x: 0,
        z: t,
        w: wide,
        d: street + d,
        low: 0,
        high: base,
      });
    }
    let x = tile * Math.floor((wide - spans[i]) / 2 / tile);
    for (const item of line) {
      places.set(
        item.platform.id,
        builder.platform(item, x, t + street, base, seen),
      );
      x += item.option.w + room.avenue;
    }
    t += street + d;
  }
  const plan = builder.finish(
    wide,
    t,
    platforms.map((p) => places.get(p.id) as Slab),
    placed,
  );
  return plan.height <= height ? plan : undefined;
}

/** Nodes without platforms. Their ranks run along X, or towards the viewer. */
export function placeNodes(
  nodes: Placed[],
  graph: Topology,
  room: Room,
  [width, height, depth]: number[],
): Plan | undefined {
  const order = new Map(graph.layout?.order?.map((id, i) => [id, i]));
  const gap = captionGap(graph.edges, room);
  const ranks: Placed[][] = [];
  for (const n of nodes) {
    ranks[n.row] ??= [];
    ranks[n.row].push(n);
  }
  for (const rank of ranks)
    rank.sort((a, b) => chosenOrder(order, a, b) || byId(a, b));
  const placed = ranks.flat().map((n) => n.id);
  const { direction } = graph;
  const inner = width - 2 * room.margin;
  if (nodes.some((n) => widthOf(n) > inner)) return;
  const rows: Row[] = [];
  const horizontal = direction === "LR" || direction === "RL";
  if (direction === "BT") ranks.reverse();
  // A graph that is too long for its direction continues like a text.
  if (!room.upright) rows.push(...fill(ranks.flat(), inner, gap));
  else if (!horizontal) {
    for (const rank of ranks) rows.push(...fill(rank, inner, gap));
  } else {
    // Each rank is a column. Columns that do not fit continue in front.
    let columns: { nodes: Placed[]; x: number; w: number }[] = [];
    const flush = () => {
      const last = columns.at(-1);
      if (!last) return;
      const w = last.x + last.w;
      const count = Math.max(...columns.map((c) => c.nodes.length));
      for (let i = 0; i < count; i++) {
        const seats = columns.flatMap(({ nodes, x, w }) => {
          const node = nodes[i];
          if (!node) return [];
          const own = widthOf(node);
          const at = x + tile * Math.floor((w - own) / 2 / tile);
          return [{ node, x: at, w: own, h: heightOf(node) }];
        });
        const h = Math.max(...seats.map((s) => s.h));
        const d = Math.max(...seats.map((s) => depthOf(s.node)));
        rows.push({ seats, w, h, d });
      }
      columns = [];
    };
    for (const rank of ranks) {
      const w = Math.max(...rank.map(widthOf));
      const last = columns.at(-1);
      let x = 0;
      if (last) {
        const gaps = last.nodes.flatMap((a) => rank.map((b) => gap(a, b)));
        x = last.x + last.w + Math.max(...gaps);
      }
      if (x + w > inner) {
        if (!room.wrap) return;
        flush();
        x = 0;
      }
      columns.push({ nodes: rank, x, w });
    }
    flush();
  }
  if (direction === "RL")
    for (const { seats, w } of rows)
      for (const seat of seats) seat.x = w - seat.x - seat.w;
  if (!rows.length)
    return {
      width: 0,
      depth: 0,
      height: 0,
      blocks: [],
      slabs: [],
      platforms: [],
      order: [],
    };
  const own = Math.max(...rows.map((r) => r.w)) + 2 * room.margin;
  const wide = tiles(own);
  const deep = rowsDepth(rows, room, 0, 0);
  if (deep > depth || wide > width) return;
  const builder = new Builder(room);
  const area = { x: 0, z: 0, w: wide, d: deep };
  builder.rows({ id: "nodes", rows }, area, 0, 0, [], own);
  const plan = builder.finish(wide, deep, [], placed);
  return plan.height <= height ? plan : undefined;
}
