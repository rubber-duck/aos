// What agents see of the screen and what they point at, as white light where it
// is in the World. A small tile beside a row or a thing says that an agent has
// its text. A frame says that it means this one, and a line leads there from
// its own floor.
//
// The Shell knows which text it gave away and where that is, see
// web/screen-view.mjs. Places are from the corner of a floor, like everything
// that stands on it, so all of this is drawn on the floor and goes with it.
import {
  type Ref,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { Animation, AnimationAsset, Asset, assetRef } from "@ipp/react";
import type { AnimationClipSource } from "@ipp/sdk";
import { palette } from "../web/cyber-glass.mjs";
import { longestWay, seconds, springs, strength } from "../web/language.mjs";
import type { Place, Senses } from "../world/room";
import type { Area } from "../world/world-manager";
import {
  BlockAsset,
  Glass,
  light,
  type Parameters,
  type Shape,
} from "./controls.tsx";
import { Run, useDriven } from "./drive.tsx";
import { frameMesh } from "./focus.ts";
import { inFront, lookKinds } from "./look-glass.ts";
import { linearColor } from "./shade.ts";
import type { Contract, Floor, Services, Size, Vec3 } from "./types.ts";
import { partsOf, useWays, Way } from "./way.tsx";
import { spacing, tail, wayHeads } from "./way-glass.ts";
import { type End, measure, type Way as WayData } from "./ways.ts";

/** Something that is shown, or goes when it is not `here` any more. */
type Shown<Thing> = Thing & {
  here: boolean;
  /** It is the same for as long as this is there. */
  key: string;
  /** Where it is among what came with it, from 0 to 1. */
  order: number;
};
type ReadMark = Senses["reading"]["marks"][number];
/** What the World calls, see `useLook`. Each returns how long that moves. */
export type LookHandle = {
  [Kind in "reading" | "pointing" | "resting"]: (value: Senses[Kind]) => number;
};

/** How wide the tile beside a row is and how far from it, in cells. */
const wide = 0.09,
  beside = 0.09;
/** How long one part takes to come and go, in seconds. */
const clockSeconds = longestWay + 2.5,
  goneSeconds = 0.6;
/** All that was read at once lights up in this time, in reading order. */
const readSeconds = 0.5;
/** How far a line stays away from a panel, and from the floor. */
const apart = 0.3,
  above = 0.02;

const identity = (bytes: Uint8Array<ArrayBuffer>) => bytes;
const dark = linearColor(palette.page);
/** The entity that everything on a floor stands on, see area.tsx. */
const anchorOf = ({ id }: Pick<Floor, "id">) => `${id}-anchor`;
const upright: Shape = {
  shape: "pane",
  bounds: { at: [0, 0, 0], size: [1, 1, 0] },
};
const flat: Shape = { shape: "plane", at: [0, 0, 0], width: 1, depth: 1 };
/** What all marks, frames and lines share. */
export function LookAssets({ contract }: { contract: Contract }) {
  const frame = useMemo(() => frameMesh(), []);
  // Every part runs once from 0 to 1 when it appears.
  const clock = useMemo(
    (): AnimationClipSource => ({
      duration: clockSeconds,
      tracks: [
        {
          property: { component: contract.CustomMaterial.id, name: "clock" },
          keys: [0, 1].map((n) => ({
            time: clockSeconds * n,
            value: { kind: "dynamic", value: contract.vec2(n, clockSeconds) },
          })),
        },
      ],
    }),
    [contract],
  );
  return (
    <>
      <BlockAsset id="look-upright" shape={upright} />
      <BlockAsset id="look-flat" shape={flat} />
      <Asset id="look-frame" data={frame} encode={identity} kind={1} />
      <AnimationAsset id="look-clock" clip={clock} />
    </>
  );
}

/**
 * One flat piece from `low` to `high`, which are the same along Y or Z. It is
 * placed `on` an entity.
 */
function Piece({
  id,
  on,
  kind,
  low,
  high,
  services,
  stays,
  ...values
}: Pick<Place, "low" | "high"> & {
  id: string;
  on: string;
  kind: number;
  services: Services;
  stays: boolean;
} & Parameters) {
  const size = high.map((n, i) => n - low[i]);
  const [x, y, z] = low.map((n, i) => n + size[i] / 2);
  const lying = size[1] === 0;
  const stay = useDriven(services, stays ? 1 : 0, {
    ...springs.turn,
    from: 1,
  });
  return (
    <>
      <Glass
        id={id}
        parent={on}
        services={services}
        glass="look"
        mesh={lying ? "look-flat" : "look-upright"}
        place={{
          x,
          y,
          z: z + inFront,
          sx: size[0],
          sy: lying ? 1 : size[1],
          sz: lying ? size[2] : 1,
        }}
        dimensions={size}
        tint={kind === lookKinds.veil ? dark : light.agent}
        kind={kind}
        clock={[services.reduced ? 1 : 0, clockSeconds]}
        stay={[stay.value, 0]}
        {...values}
      />
      {!services.reduced && (
        <Animation
          source={assetRef("look-clock")}
          autoPlay
          bindings={[{ target: id, track: 0 }]}
        />
      )}
      {stay.drive([[id, "stay.x"]])}
    </>
  );
}

/** Where the tile is: beside a panel or a block, else on the floor. */
function besideOf(
  { low, high, side }: Partial<Place>,
  { depth }: Pick<Size, "depth">,
) {
  // Something without a place of its own belongs to the whole floor.
  if (!low || !high)
    return {
      low: [beside, above, depth - 1 + beside],
      high: [beside + wide, above, depth - beside],
    };
  // Rows that follow each other keep a gap. A block has it at its front.
  const gap = Math.min(0.04, 0.2 * (high[1] - low[1]));
  const left = side ?? low[0];
  return {
    low: [left - beside - wide, low[1] + gap, high[2]],
    high: [left - beside, high[1] - gap, high[2]],
  };
}
/** The tile beside something that an agent has read. */
function Mark({
  id,
  mark,
  area,
  services,
}: {
  id: string;
  mark: Shown<ReadMark>;
  area: Floor;
  services: Services;
}) {
  const { n, order, here, held } = mark;
  // Reading it once more is a new light on a tile that stays.
  const [first] = useState(n);
  const again = n > first;
  return (
    <>
      <Piece
        id={id}
        on={anchorOf(area)}
        services={services}
        kind={lookKinds.tile}
        timing={[order * readSeconds, 0]}
        piece={[held ? 1 : 0, 0]}
        stays={here}
        {...besideOf(mark, area)}
      />
      {again && !services.reduced && (
        <Run
          key={n}
          id={`${id}-${n}`}
          contract={services.contract}
          targets={[id]}
          keys={{
            "stay.y": [
              [0, 0],
              [seconds.touch, 1],
              [3 * seconds.settle, 0],
            ],
          }}
        />
      )}
    </>
  );
}

/** The line around something that an agent points at. */
function Frame({
  id,
  thing,
  area,
  services,
}: {
  id: string;
  thing: Shown<Place>;
  area: Floor;
  services: Services;
}) {
  const { low, high, side, width = 0, here } = thing;
  // It shines when it appears and cools down.
  const shown = useDriven(services, here ? strength.steady + 0.1 : 0, {
    ...(here ? springs.cool : springs.turn),
    from: strength.fresh,
  });
  // It lies on a panel, so its origin has to be in front of that one's.
  const x = side === undefined ? (low[0] + high[0]) / 2 : side + width / 2;
  const y = (low[1] + high[1]) / 2;
  const corner = (at: number[]) => [at[0] - x, at[1] - y, -inFront];
  // Around a line of text the line is finer, so its light leaves that readable.
  const fine = Math.min(1, (high[1] - low[1]) / 0.7);
  return (
    <>
      <Glass
        id={id}
        parent={anchorOf(area)}
        services={services}
        glass="frame"
        mesh="look-frame"
        place={{ x, y, z: high[2] + inFront }}
        tint={light.agent}
        low={corner(low)}
        high={corner(high)}
        edge={[0.06 * fine, 0.028 * fine]}
        shown={shown.value}
      />
      {shown.drive([[id, "shown"]])}
    </>
  );
}

/**
 * The way on a floor from its edge, where the line over the ground ends, to the
 * frame around `thing`. It turns in front of the panel and goes up beside it.
 */
export function leadTo(
  { low, high, side, width: panel = 0 }: Place,
  { edge, offset }: Pick<End, "edge" | "offset">,
  area: Size,
): Vec3[] {
  const [x, z] = {
    front: [offset, area.depth],
    back: [offset, 0],
    left: [0, offset],
    right: [area.width, offset],
  }[edge];
  const row = side !== undefined;
  const middle = (low[0] + high[0]) / 2;
  const before = Math.min(area.depth, high[2] + (row ? 0.12 : 0.3));
  if (!row)
    return [
      [x, 0, z],
      [x, 0, before],
      [middle, 0, before],
      [middle, 0, high[2]],
      ...(low[1] > above ? ([[middle, low[1], high[2]]] satisfies Vec3[]) : []),
    ];
  const left = x < side + panel / 2;
  const up = left ? side - apart : side + panel + apart;
  const y = (low[1] + high[1]) / 2;
  return [
    [x, 0, z],
    [x, 0, before],
    [up, 0, before],
    [up, y, before],
    [left ? low[0] : high[0], y, before],
  ];
}
/** The pieces of it. The light arrives at the floor after `delay` seconds. */
function Lead({
  id,
  on,
  points,
  delay,
  speed,
  here,
  services,
}: {
  id: string;
  on: string;
  points: Vec3[];
  delay: number;
  speed: number;
  here: boolean;
  services: Services;
}) {
  let gone = 0;
  return points.slice(1).map((to, i) => {
    const from = points[i];
    const length = Math.hypot(...to.map((n, axis) => n - from[axis]));
    const start = gone;
    gone += length;
    if (length < 0.01) return null;
    const axis = to.findIndex((n, at) => Math.abs(n - from[at]) > 0.001);
    // A line needs some room beside it for its glow.
    const room = axis === 0 && from[1] > 0 ? 1 : axis === 0 ? 2 : 0;
    const [low, high] = [Math.min, Math.max].map((pick, side) =>
      to.map((n, at) => {
        const value = pick(n, from[at]);
        return at === room ? value + (side ? 0.2 : -0.2) : value;
      }),
    );
    if (low[1] === high[1]) low[1] = high[1] = high[1] + above;
    return (
      <Piece
        key={i}
        id={`${id}-${i}`}
        on={on}
        services={services}
        kind={lookKinds.way}
        low={low}
        high={high}
        timing={[delay + start / speed, speed]}
        piece={[
          // The picture of a lying piece starts at its far end.
          (axis === 2 ? to[2] > from[2] : to[axis] < from[axis]) ? 1 : 0,
          axis === 0 ? 0 : 1,
        ]}
        stays={here}
      />
    );
  });
}

/** The line over the ground from the floor of an agent to another floor. */
function Line({
  id,
  way,
  here,
  services,
}: {
  id: string;
  way: WayData;
  here: boolean;
  services: Services;
}) {
  const { up, whole, speed } = measure(way);
  const end = whole - up;
  const level = useDriven(services, here ? strength.steady : 0, {
    ...springs.turn,
    from: strength.steady,
  });
  const parts = partsOf(id);
  const { reduced, contract } = services;
  return (
    <>
      <Way
        id={id}
        way={way}
        services={services}
        tint={light.agent}
        trail={light.agent}
        head={[wayHeads.point, 1, spacing]}
        run={
          reduced
            ? [end + tail + 1, end, 0, level.value]
            : [-up, -up, 0, level.value]
        }
        lost={services.lost}
      />
      {!reduced && (
        <Run
          id={`${id}-run`}
          contract={contract}
          targets={parts}
          keys={{
            "run.x": [
              [0, -up],
              [(whole + tail + 1) / speed, end + tail + 1],
            ],
            "run.y": [
              [0, -up],
              [whole / speed, end],
            ],
          }}
        />
      )}
      {level.drive(parts.map((part) => [part, "run.w"]))}
    </>
  );
}

const placeOf = ({ x, z, width, depth, elevation }: Floor) =>
  [x, z, width, depth, elevation].join(" ");
type State = {
  marks: Map<string, Shown<ReadMark>>;
  things: Map<string, Shown<Place>>;
  panels: Map<string, Shown<Place>>;
  /** Counts what has been shown. */
  n: number;
  /** The Area of the agent that points. */
  from?: string;
};
/**
 * Keeps what agents read and point at, and gives the elements that show it.
 * `reading`, `pointing` and `resting` in `handle` replace what was there, see
 * `Senses` in world/room.ts.
 */
export function useLook(
  handle: Ref<LookHandle>,
  services: Services,
  areas: readonly Area[],
) {
  const [, draw] = useState(0);
  const state = useRef<State>({
    marks: new Map(),
    things: new Map(),
    panels: new Map(),
    n: 0,
  }).current;
  const { reduced } = services;
  const commands = useMemo((): LookHandle => {
    const redraw = () => draw((n) => n + 1);
    /** Takes `next` over into `known`. What is not in it any more goes. */
    function replace<Thing extends Pick<Place, "id" | "area">>(
      known: Map<string, Shown<Thing>>,
      next: Thing[],
    ) {
      const ids = new Set(next.map((one) => one.id));
      for (const [id, one] of known) {
        if (ids.has(id) || !one.here) continue;
        if (reduced) {
          known.delete(id);
          continue;
        }
        const gone = { ...one, here: false };
        known.set(id, gone);
        setTimeout(() => {
          if (known.get(id) === gone) known.delete(id);
          redraw();
        }, 1000 * goneSeconds);
      }
      for (const [i, one] of next.entries()) {
        const old = known.get(one.id);
        // Something that comes back while it goes appears anew.
        const same = old?.here && old.area === one.area ? old : undefined;
        known.set(one.id, {
          ...one,
          here: true,
          key: same?.key ?? `look-${++state.n}`,
          order: same?.order ?? i / next.length,
        });
      }
      redraw();
    }
    return {
      reading({ marks }) {
        replace(state.marks, marks);
        return clockSeconds;
      },
      pointing({ from, things }) {
        // The line leaves together with what it leads to.
        if (things.length) state.from = from;
        replace(state.things, things);
        return clockSeconds;
      },
      resting({ panels }) {
        replace(state.panels, panels);
        return goneSeconds;
      },
    };
  }, [state, reduced]);
  useImperativeHandle(handle, () => commands, [commands]);

  const byAddress = new Map<string | undefined, Area>(
    areas.map((a) => [a.address, a]),
  );
  const own = byAddress.get(state.from);
  const wayTo = useWays(areas);
  // One line for each floor, to the first thing on it.
  const lines = new Map<string, LineToProps>();
  for (const thing of state.things.values()) {
    const area = byAddress.get(thing.area);
    if (!own || !area || area.id === own.id || lines.has(area.id)) continue;
    // A floor that is carried gets its line back where it is put down.
    if (area.held || own.held) continue;
    const key = `${thing.key}-line-${placeOf(own)}-${placeOf(area)}`;
    const { way, n } = wayTo(key, { from: own, to: area });
    const id = `${key}-${n}`.replace(/[ .]/g, "_");
    lines.set(area.id, { id, way, thing, area });
  }
  const placed = <Thing extends Pick<Place, "area">>(
    known: Map<string, Thing>,
  ) =>
    [...known.values()].flatMap((one) => {
      const area = byAddress.get(one.area);
      return area ? [{ one, area }] : [];
    });
  const elements = (
    <>
      {placed(state.panels).map(({ one, area }) => (
        <Piece
          key={one.key}
          id={one.key}
          on={anchorOf(area)}
          kind={lookKinds.veil}
          low={one.low}
          high={one.high}
          timing={[0, 0]}
          stays={one.here}
          services={services}
        />
      ))}
      {placed(state.marks).map(({ one, area }) => (
        <Mark key={one.key} id={one.key} mark={one} {...{ area, services }} />
      ))}
      {placed(state.things).map(({ one, area }) => (
        <Frame key={one.key} id={one.key} thing={one} {...{ area, services }} />
      ))}
      {[...lines.values()].map((line) => (
        <LineTo key={line.id} {...line} services={services} />
      ))}
    </>
  );
  const grounds = [...lines.values()].flatMap(({ id }) => partsOf(id));
  return { elements, grounds };
}
type LineToProps = {
  id: string;
  way: WayData;
  thing: Shown<Place>;
  area: Floor;
};
/** The whole line from the floor of the agent to the thing on another one. */
function LineTo({
  id,
  way,
  thing,
  area,
  services,
}: LineToProps & { services: Services }) {
  const { whole, speed } = measure(way);
  const { here } = thing;
  return (
    <>
      <Line {...{ id, way, here, services }} />
      <Lead
        id={`${id}-lead`}
        on={anchorOf(area)}
        points={leadTo(thing, way.end, area)}
        delay={whole / speed}
        {...{ speed, here, services }}
      />
    </>
  );
}
