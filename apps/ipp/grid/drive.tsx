// What moves in the World is a number of a part, and IPP's clock moves it. So a
// busy actor cannot stall anything. A `Spring` follows a value that may change
// at any moment, and a `Run` plays given keys once or in a loop. Both add to
// what the part is authored with. A number is named "run.x" for one component
// of a parameter, "raise" for a whole one and "Transform.y" for a place. Flat
// parts have "paint.w" for a value of their paint, see cyber-paint.ts, and
// "around.x" for an edge of the line around what has the focus.
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  Animation,
  AnimationAsset,
  type AnimationHandle,
  assetRef,
  Entity,
  useWorld,
} from "@ipp/react";
import type * as sdk from "@ipp/sdk";
import { clipSeconds } from "./arrival.ts";
import { typeOf } from "./materials.ts";
import { blinks } from "../web/language.mjs";
import type {
  Contract,
  ParameterType,
  Services,
  Vec2,
  Vec3,
  Vec4,
} from "./types.ts";

type Axis = "x" | "y" | "z" | "w";
/** A number of a part, such as "run.x" or "raise". */
export type Path = string;
/** What moves a number: the part and the number. */
export type Target = [id: string, path: Path];
/** Times in seconds, and what the number is then. */
export type Keys = readonly (readonly [time: number, value: number])[];
/** What a spring does, apart from its numbers. */
type SpringProps = {
  to: number;
  from?: number;
  frequency?: number;
  damping?: number;
  strike?: unknown;
  at?: number;
  speed?: number;
  pace?: number;
  jumps?: boolean;
};
/** A number with what moves it, see `useDriven`. */
export type Driven = {
  value: number;
  drive(drives: Target[]): ReactNode;
};

const index: Record<Axis, number> = { x: 0, y: 1, z: 2, w: 3 };
/** The fields of a component, or one that only its material knows. */
type Driver =
  | { component: number; offsets: readonly number[] }
  | { component: number; name: string };
type Property = {
  property: Driver;
  value(n: number): sdk.AnimationValue;
};
/** A vector with `n` in one place. */
function alone(n: number, part: Axis, size: 2): Vec2;
function alone(n: number, part: Axis, size: 3): Vec3;
function alone(n: number, part: Axis, size: 4): Vec4;
function alone(n: number, part: Axis, size: number) {
  return Array.from({ length: size }, (_, i) => (i === index[part] ? n : 0));
}
/** The property and the values of a number, in IPP's terms. */
function property(contract: Contract, path: Path): Property {
  const { CustomMaterial } = contract;
  const [name, part] = path.split(".") as [string, Axis];
  const f32 = (n: number) => ({ kind: "f32", value: n }) as const;
  if (name === "CanvasStyle")
    return {
      property: {
        component: contract.CanvasStyle.id,
        offsets: [contract.CanvasStyle.fields.y.offset],
      },
      value: f32,
    };
  if (name === "Transform" && part !== "w")
    return {
      property: {
        component: contract.Transform.id,
        offsets: [contract.Transform.fields[part].offset],
      },
      value: f32,
    };
  const { GuiSkin, CanvasPaint } = contract;
  const [at, type]: [Driver, ParameterType] =
    name === "paint"
      ? [
          {
            component: GuiSkin.id,
            offsets: [GuiSkin.partsOffset(0, "paint_data")],
          },
          "vec4",
        ]
      : ["around", "head"].includes(name)
        ? [
            {
              component: CanvasPaint.id,
              name: name === "head" ? "profile" : "light",
            },
            "vec4",
          ]
        : [{ component: CustomMaterial.id, name }, typeOf(name)];
  const dynamic = {
    f32: (n) => contract.f32(n),
    vec2: (n) => contract.vec2(...alone(n, part, 2)),
    vec3: (n) => contract.vec3(...alone(n, part, 3)),
    vec4: (n) => contract.vec4(...alone(n, part, 4)),
  } satisfies Record<ParameterType, (n: number) => sdk.DynamicValue>;
  return {
    property: at,
    value: (n) => ({ kind: "dynamic", value: dynamic[type](n) }),
  };
}

// The sample time of these clips is the value itself, from -range to range, so a
// spring keeps its speed when the value changes. "-carry.x" goes the other way.
const vec = (name: string, parts: string) =>
  Array.from(parts, (part) => `${name}.${part}`);
type Clip = { range: number; tracks: Path[] };
const worldClips: Record<string, Clip> = {
  "grid-drive": {
    range: 128,
    tracks: [
      ...vec("Transform", "xyz"),
      ...vec("carry", "xyz"),
      "-carry.x",
      "-carry.y",
      "raise",
      ...vec("states", "xyzw"),
      ...vec("lights", "xyzw"),
      ...vec("high", "xyz"),
      "work.z",
      ...vec("waitWay", "xyw"),
      ...vec("waitFlag", "xw"),
      ...vec("doors", "xyzw"),
      ...vec("hand", "xyzw"),
      ...vec("voiceLevels1", "xyzw"),
      ...vec("voiceLevels2", "xyzw"),
      ...vec("moods1", "xyzw"),
      ...vec("moods2", "xyzw"),
      ...vec("trail", "xyz"),
      ...vec("-trail", "xyz"),
      ...vec("pull", "xyzw"),
      ...vec("reaches", "xy"),
      ...vec("count", "xyzw"),
      ...vec("over", "xyzw"),
      ...vec("overLight", "xyz"),
      ...vec("run", "zw"),
      ...vec("stop", "xy"),
      "heat",
      ...vec("drawn", "xyzw"),
      ...vec("fill", "xyz"),
      "stay.x",
      ...vec("raises", "xy"),
      ...vec("level", "xy"),
      "shown",
      "lost",
      "top",
      "appear",
    ],
  },
  // Ways are longer than anything else that moves.
  "grid-way": { range: 1024, tracks: vec("run", "xy") },
  // Steps are counted, and nobody knows how many there will be. The others are
  // sets of columns, see waiting.ts.
  "grid-count": {
    range: 65536,
    tracks: [...vec("work", "xyw"), ...vec("waitFlag", "yz")],
  },
};
// What is written on a block, in the units of its canvas.
const labelClips: Record<string, Clip> = {
  "canvas-drive": { range: 4096, tracks: ["CanvasStyle.y"] },
};
const flatClips: Record<string, Clip> = {
  // The light and the place of a control, and how new its last step is.
  "flat-drive": { range: 8, tracks: ["paint.w"] },
  "flat-count": {
    range: 65536,
    tracks: ["paint.y", "paint.z", ...vec("around", "xyzw")],
  },
};
type Track = { source: string; range: number; track: number };
const tracks = new Map<Path, Track>(
  Object.entries({ ...worldClips, ...labelClips, ...flatClips }).flatMap(
    ([source, { range, tracks }]) =>
      tracks.map((path, track) => [path, { source, range, track }] as const),
  ),
);
function trackOf(path: Path) {
  const track = tracks.get(path);
  if (!track) throw Error(`Nothing moves ${path}`);
  return track;
}

const clipsOf = { world: worldClips, labels: labelClips, flat: flatClips };
/**
 * The clips that springs need: those of a World, or of a canvas with the
 * `labels` of blocks or with `flat` panels and controls.
 */
export function DriveAssets({
  contract,
  on = "world",
}: {
  contract: Contract;
  on?: keyof typeof clipsOf;
}) {
  const made = useMemo(
    () =>
      Object.entries(clipsOf[on]).map(([id, { range, tracks }]) => ({
        id,
        clip: {
          duration: 2 * range,
          tracks: tracks.map((path) => {
            const sign = path.startsWith("-") ? -1 : 1;
            const { property: at, value } = property(
              contract,
              path.replace("-", ""),
            );
            return {
              property: at,
              keys: [-range, range].map((n) => ({
                time: n + range,
                value: value(sign * n),
              })),
            };
          }),
        },
      })),
    [contract, on],
  );
  return made.map(({ id, clip }) => (
    <AnimationAsset key={id} id={id} clip={clip} />
  ));
}

// Writing a parameter again takes away what springs and clips have added to it,
// and they only add what changes from then on. So a parameter that something
// moves keeps the value it was authored with for as long as that is there. If
// another number in the same vector changes, it has to be driven as well: with
// `useHeld` it jumps.

/**
 * An animation that is moved by hand. It gets the `ref`, and `lost` as its key,
 * and `move` calls one of its controls.
 *
 * IPP takes one away that is still wanted if an older change of the World gets
 * to it after a newer one. Then `lost` counts up, and a new one takes its
 * place that has not moved yet.
 */
export function useMoved() {
  const ref = useRef<AnimationHandle>(null);
  const [lost, lose] = useState(0);
  const move = (control: (handle: AnimationHandle) => Promise<void>) => {
    if (ref.current)
      control(ref.current).catch(() => lose((n) => (n === lost ? n + 1 : n)));
  };
  return { ref, lost, move };
}

/**
 * How far beyond the values it has had a spring may go. IPP ends one that is
 * closer to its target than a small part of this room, so in all the room of a
 * long clip it would end before it has moved by one.
 */
const swing = 64;

type State = {
  moved: boolean;
  lost: number;
  low: number;
  high: number;
  to?: number;
  strike?: unknown;
};

/**
 * Adds how far `to` is from `from`, the value the targets are authored with, to
 * the numbers of the `drives`: a list of [target, path]. Whenever `strike`
 * changes it starts anew from the value `at` or gets a push of `speed`. With a
 * `pace` it is no spring, but goes there with that many per second and stops.
 */
export function Spring({
  to,
  from = to,
  frequency = 1,
  damping = 1,
  drives,
  strike,
  at,
  speed,
  pace,
  jumps = false,
}: SpringProps & { drives: Target[] }) {
  const { ref, lost, move } = useMoved();
  const [start] = useState(from);
  const state = useRef<State>({
    moved: false,
    lost,
    low: start,
    high: start,
  });
  const { source, range } = trackOf(drives[0][1]);
  useEffect(() => {
    const { moved, strike: last, low, high } = state.current;
    const struck = strike !== last;
    const renewed = lost !== state.current.lost;
    // Until its first move the spring has nothing to add.
    if (to === start && !moved && !struck) return;
    const position = renewed
      ? to
      : struck && at !== undefined
        ? at
        : moved
          ? undefined
          : start;
    const up = to >= (position ?? state.current.to ?? start);
    const seen = [low, high, to, position ?? to];
    const values = { low: Math.min(...seen), high: Math.max(...seen) };
    state.current = { moved: true, strike, to, lost, ...values };
    if (jumps)
      return move((spring) =>
        spring.motion({
          mode: { kind: "hold" },
          min: 0,
          max: 2 * range,
          position: to + range,
          velocity: 0,
        }),
      );
    if (pace)
      return move((spring) =>
        spring.motion({
          // The least friction that IPP takes. On a way that is nothing.
          mode: { kind: "decay", friction: 0.001 },
          // It ends when it is slower than a small part of this room.
          min: Math.max(0, (up ? values.low - swing : to) + range),
          max: Math.min(2 * range, (up ? to : values.high + swing) + range),
          ...(position !== undefined && { position: position + range }),
          velocity: up ? pace : -pace,
        }),
      );
    const room = swing + values.high - values.low + Math.abs(speed ?? 0);
    move((spring) =>
      spring.motion({
        mode: { kind: "spring", target: to + range, frequency, damping },
        min: Math.max(0, values.low - room + range),
        max: Math.min(2 * range, values.high + room + range),
        ...(position !== undefined && { position: position + range }),
        ...(struck && { velocity: speed ?? 0 }),
      }),
    );
  }, [
    to,
    start,
    frequency,
    damping,
    strike,
    at,
    speed,
    pace,
    jumps,
    range,
    lost,
  ]);
  return (
    <Animation
      key={lost}
      ref={ref}
      source={assetRef(source)}
      bindings={drives.map(([target, path]) => ({
        target,
        track: trackOf(path).track,
        additive: true,
        referenceTime: start + range,
      }))}
    />
  );
}

/**
 * A number that follows `to`. `value` is what its targets are authored with, and
 * `drive` gives the element that moves it on the [target, path] of a list.
 * Without motion it just is what it follows.
 */
export function useDriven(
  { reduced }: Pick<Services, "reduced">,
  to: number,
  { from = to, ...spring }: Omit<SpringProps, "to">,
): Driven {
  const [start] = useState(from);
  if (reduced) return { value: to, drive: () => null };
  return {
    value: start,
    drive: (drives) => (
      <Spring
        key={drives[0].join(" ")}
        {...spring}
        {...{ to, drives }}
        from={start}
      />
    ),
  };
}

/**
 * A number that is at once what it follows, for the ones that share a vector
 * with others that move. `from` is what it is authored with.
 */
export const useHeld = (
  services: Pick<Services, "reduced">,
  to: number,
  from = to,
) => useDriven(services, to, { from, jumps: true });

/**
 * Plays `keys` once, or again and again with `looping`: for each path a list of
 * [seconds, value]. The targets are authored with the first values, see
 * `first`, and keep the last ones for as long as this is there.
 *
 * IPP takes a clip and its change away before it writes anything else, so its
 * targets show for a moment what they are authored with. Where that can be
 * seen, let another number at `onEnd` say how it ended, and remove this at
 * `onOver`, when IPP has that number.
 */
export function Run({
  id,
  contract,
  keys,
  targets,
  delay = 0,
  looping,
  onEnd,
  onOver,
}: {
  id: string;
  contract: Contract;
  keys: Record<Path, Keys>;
  targets: string[];
  delay?: number;
  looping?: boolean;
  onEnd?(): void;
  onOver?(): void;
}) {
  const world = useWorld();
  const [clip] = useState(() => {
    const paths = Object.entries(keys);
    const end = Math.max(...paths.flatMap(([, list]) => list.map(([t]) => t)));
    return {
      duration: clipSeconds(delay + end),
      tracks: paths.map(([path, list]) => {
        const { property: at, value } = property(contract, path);
        const wait: Keys = delay ? [[-delay, list[0][1]]] : [];
        return {
          property: at,
          keys: [...wait, ...list].map(([t, n]) => ({
            time: delay + t,
            value: value(n),
          })),
        };
      }),
    };
  });
  const latest = useRef({ onEnd, onOver });
  latest.current = { onEnd, onOver };
  // The clock of this actor only cleans up after what is over. A clip starts
  // when IPP has loaded it.
  const [started, start] = useState(false);
  useEffect(() => {
    if (looping) return;
    let timer: ReturnType<typeof setTimeout>, stop: (() => void) | undefined;
    const over = () => {
      if (world.getCommitStatus().status === "pending") return;
      stop?.();
      latest.current.onOver?.();
    };
    timer = setTimeout(
      () => {
        latest.current.onEnd?.();
        if (!latest.current.onOver) return;
        // Changes that wait are sent as one, so this waits for the first.
        timer = setTimeout(() => {
          stop = world.subscribeCommits(over);
          over();
        }, 150);
      },
      1000 * clip.duration + 60,
    );
    return () => {
      clearTimeout(timer);
      stop?.();
    };
  }, [clip, looping, world, started]);
  return (
    <>
      <AnimationAsset id={id} clip={clip} />
      <Animation
        source={assetRef(id)}
        autoPlay
        looping={looping}
        onPlaybackEvent={({ kind }) => kind === "started" && start(true)}
        bindings={targets.flatMap((target) =>
          clip.tracks.map((_, track) => ({ target, track })),
        )}
      />
    </>
  );
}

// The light is out from the start of a blink to its end.
const blinkKeys: Keys = [
  [0, 0],
  ...blinks.flatMap(
    ([from, to]): Keys => [
      [from, 0],
      [from + 0.01, -0.88],
      [to, -0.88],
      [to + 0.01, 0],
    ],
  ),
];
/**
 * What the light at `path` does when `failed` turns true while this is there: it
 * goes out twice. What had failed before the screen could see it is still.
 */
export function Blink({
  id,
  failed,
  path,
  targets,
  services,
}: {
  id: string;
  failed: boolean;
  path: Path;
  targets: string[];
  services: Pick<Services, "reduced" | "contract">;
}) {
  const [seen, setSeen] = useState({ failed, n: 0 });
  if (seen.failed !== failed) setSeen({ failed, n: seen.n + (failed ? 1 : 0) });
  if (services.reduced || !seen.n) return null;
  return (
    <Entity id={`${id} blinks`}>
      <Run
        key={seen.n}
        id={`${id} blink ${seen.n}`}
        contract={services.contract}
        targets={targets}
        keys={{ [path]: blinkKeys }}
      />
    </Entity>
  );
}
