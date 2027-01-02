// The assistant in the World. It is one cube of 64 lamps without a floor, and
// everything that it does is done by its pieces, see cube-glass.ts. This decides
// what moves next, and IPP's springs and clips move it. Each mood has a number of
// its own, so the cube can be in several and go from any of them to any other.
import {
  type Ref,
  useContext,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { Asset } from "@ipp/react";
import type { Mood } from "../world/room";
import type { Berth } from "../world/world-manager";
import { height, springs } from "../web/language.mjs";
import type { ShownArea } from "./area.tsx";
import { Glass, light, Part } from "./controls.tsx";
import { core, cubeMesh, edge, gap } from "./cube-glass.ts";
import { type Page, Panel } from "./cube-panel.tsx";
import { Blink, type Path, Run, Spring, type Target } from "./drive.tsx";
import type { Floor, Services, Vec2, Vec3 } from "./types.ts";
import { pulses, pulseSeconds } from "./voice.ts";
import { Focus } from "./way.tsx";
import { overlap } from "./ways.ts";

const identity = (bytes: Uint8Array<ArrayBuffer>) => bytes;
/** What can be seen of it, and the parameter that says it. */
const moods = {
  listening: "moods1.x",
  thinking: "moods1.y",
  speaking: "moods1.z",
  working: "moods1.w",
  waits: "moods2.x",
  failed: "moods2.y",
  done: "moods2.z",
  asleep: "moods2.w",
} satisfies Partial<Record<Mood, Path>>;
type Seen = keyof typeof moods;
/** Those that the ground below it shows too. */
const grounded: Seen[] = [
  ...(["listening", "speaking", "waits", "failed", "done", "asleep"] as const),
];
/** How much it listens before anybody can hear the user. */
const connecting = 0.4;
/** How high its lowest pieces float above what is below it, in cells. */
const hover = { usual: 1, asleep: 0 };
/** The first slice, and the last one, which follows it. */
const flight = {
  lead: { frequency: 1.25, damping: 0.95 },
  last: { frequency: 0.72, damping: 0.8 },
};
/** The tiles around it that can rise, and how far it goes before it gets others. */
const patch = 32,
  near = 3;
const buildSeconds = 1.5,
  leaveSeconds = 0.9;
/** Its page closes before it leaves, and opens again where it arrives. */
const closesIn = 320,
  arrivesIn = 750;
/** When it turns on a way with a corner. All three are in milliseconds. */
const turnAfter = 420;
/** How many moves its slices make while it thinks, and in how many seconds. */
const thought = { moves: 1024, seconds: 1280 };
/** How long they need to come home, in milliseconds. */
const settlesIn = 1200;

/** Moves a number of `id` to where it belongs. Without motion it jumps there. */
function Moved({
  id,
  more = [],
  path,
  to,
  from,
  services,
  ...spring
}: {
  id: string;
  more?: Target[];
  path: Path;
  to: number;
  from: number;
  services: Services;
  frequency?: number;
  damping?: number;
}) {
  return (
    <Spring
      {...{ ...springs.turn, ...spring, to, from }}
      jumps={services.reduced}
      drives={[[id, path], ...more]}
    />
  );
}

const slots = Array.from({ length: pulses }, (_, i) => ({
  age: `voiceAges${i < 4 ? 1 : 2}.${"xyzw"[i % 4]}`,
  level: `voiceLevels${i < 4 ? 1 : 2}.${"xyzw"[i % 4]}`,
}));
/** A syllable: the `n`th, and how loud it is, below 0 for the assistant. */
type Loud = { n: number; level: number };
function Pulse({
  slot,
  n,
  level,
  targets,
  services,
}: Loud & { slot: number; targets: string[]; services: Services }) {
  const { age, level: path } = slots[slot];
  return (
    <>
      {n > 0 && (
        <Run
          key={n}
          id={`cube-pulse-${n}`}
          contract={services.contract}
          targets={targets}
          keys={{
            [age]: [
              [0, 0],
              [pulseSeconds, 1],
            ],
          }}
        />
      )}
      <Spring
        to={level}
        from={0}
        frequency={7}
        damping={1}
        jumps={services.reduced}
        drives={targets.map((target) => [target, path])}
      />
    </>
  );
}

/** Where a piece is that has left, from the middle of the cube, in pieces. */
function placeOfAway(n: number): Vec3 {
  const far = (edge - 1) / 2;
  const [x, z, y] = [1, edge, edge ** 2].map((i) => Math.floor(n / i) % edge);
  return [x - far, far - y, z - far];
}
/** A piece on its way to an application, where it stays while it works there. */
function Piece({
  n,
  at,
  home,
  back = false,
  services,
}: {
  n: number;
  at: Vec3;
  home: Vec3;
  back?: boolean;
  services: Services;
}) {
  const id = `cube-piece-${n}`;
  const [stage, setStage] = useState(0);
  useEffect(() => {
    setStage(back ? 3 : 0);
    const timers = [0.06, 0.55, 1.15].map((s, i) =>
      setTimeout(() => setStage((back ? 3 : 0) + i + 1), 1000 * (s + 0.07 * n)),
    );
    return () => timers.forEach(clearTimeout);
  }, [back, n]);
  const high = Math.max(home[1], at[1]) + 1.6 + 0.25 * n;
  // Up, across and down, always along the grid.
  const way: Vec3[] = [
    home,
    [home[0], high, home[2]],
    [at[0], high, at[2]],
    at,
    [at[0], high, at[2]],
    [home[0], high, home[2]],
    home,
  ];
  const [x, y, z] = services.reduced ? (back ? home : at) : way[stage];
  const [start] = useState(home);
  const shared = { services, frequency: 1.7, damping: 0.9 };
  return (
    <>
      <Glass
        id={id}
        services={services}
        glass="cube"
        mesh="cube-piece"
        appear={2}
        place={{ x: start[0], y: start[1], z: start[2] }}
      />
      <Moved {...{ ...shared, id }} path="Transform.x" to={x} from={start[0]} />
      <Moved {...{ ...shared, id }} path="Transform.y" to={y} from={start[1]} />
      <Moved {...{ ...shared, id }} path="Transform.z" to={z} from={start[2]} />
    </>
  );
}

/** Where a number goes and where it was, and the spring that takes it there. */
type Move = [
  to: number,
  from: number,
  { frequency?: number; damping?: number },
];
/** What it does to the floor of an application: its light and its waves. */
function Over({
  id,
  at,
  half,
  strength,
  tint,
  services,
}: {
  id: string;
  at: Vec2;
  half: number;
  strength: number;
  tint: Vec3;
  services: Services;
}) {
  // A floor knows nothing of the cube, so all of these start at 0. Its light
  // comes when its place is right.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 1000 * buildSeconds);
    return () => clearTimeout(timer);
  }, []);
  const values: Record<Path, Move> = {
    "over.x": [at[0], 0, flight.lead],
    "over.y": [at[1], 0, flight.lead],
    "over.z": [ready ? strength : 0, 0, { frequency: 1.6, damping: 1 }],
    "over.w": [half, 0, { frequency: 20, damping: 1 }],
    ...Object.fromEntries(
      tint.map((to, i): [Path, Move] => [
        `overLight.${"xyz"[i]}`,
        [to, 0, { frequency: 3, damping: 1 }],
      ]),
    ),
  };
  return Object.entries(values).map(([path, [to, was, spring]]) => (
    <Moved key={path} {...{ id, services, path, to, ...spring }} from={was} />
  ));
}

const silent = Array.from({ length: pulses }, () => ({ n: 0, level: 0 }));
/** How loud a voice is for people who want no motion. */
const still = 0.6;
export type Assistant = {
  /** All that it does at the moment. Without any it is at rest. */
  moods?: readonly Mood[] | null;
  /** Where the user's words start, and where its own go. */
  from?: Vec2;
  steps?: { done: number; running?: boolean };
  /** The places where pieces of it work, and whether they come `back`. */
  away?: Vec3[];
  back?: boolean;
  /**
   * What it asks or shows. It is made of the front slice, so it is as high as the
   * cube. Its width is that of the cube times a whole number.
   */
  panel?: Page;
  /**
   * "answered" when the user has answered what it waits for, and "reaches"
   * while it uses something in the Shell.
   */
  touch?: "answered" | "reaches";
  /** For its panel. */
  font?: string;
  icons?: string;
};
export type CubeHandle = {
  /**
   * What the assistant does. It keeps what is not mentioned, and without `moods`
   * it leaves. The result is for how many seconds something moves.
   */
  assistant(next: Assistant): number;
  /** Somebody got louder. With `lift` it still is the same syllable. */
  level(pulse: { who: "you" | "agent"; level: number; lift?: boolean }): number;
};
type Host = Floor & { address: string };
/**
 * Keeps the assistant, and takes what it does from `handle`. It is at the
 * `berth`, among the `areas`.
 */
export function useCube(
  handle: Ref<CubeHandle>,
  services: Services,
  areas: readonly Host[],
  berth?: Berth,
) {
  const [now, setNow] = useState<Assistant>();
  const [list, setList] = useState<Loud[]>(silent);
  const state = useRef<{
    n: number;
    next: number;
    timer?: ReturnType<typeof setTimeout>;
  }>({ n: 0, next: 0 }).current;
  const { reduced } = services;
  const commands = useMemo(
    (): CubeHandle => ({
      assistant(next) {
        clearTimeout(state.timer);
        setNow((old) => (old || next.moods ? { ...old, ...next } : undefined));
        if (next.moods === null)
          state.timer = setTimeout(
            () => {
              setNow(undefined);
              setList(silent);
            },
            reduced ? 0 : 1000 * leaveSeconds,
          );
        return 2;
      },
      level({ who, level, lift }) {
        const loud = who === "you" ? level : -level;
        // Without motion the lamps are lit for as long as somebody speaks.
        if (reduced) {
          const now = { n: 0, level: still * Math.sign(loud) };
          setList(silent.map((one, i) => (i ? one : now)));
          return pulseSeconds;
        }
        if (!level) return pulseSeconds;
        if (!lift) state.next++;
        const slot = (state.next + pulses - 1) % pulses;
        const n = lift ? undefined : ++state.n;
        setList((old) =>
          old.map((one, i) =>
            i === slot ? { n: n ?? one.n, level: loud } : one,
          ),
        );
        return pulseSeconds;
      },
    }),
    [state, reduced],
  );
  useImperativeHandle(handle, () => commands, [commands]);
  const last = useRef(berth);
  if (berth) last.current = berth;
  // It is still there while it leaves.
  const place = berth ?? last.current;
  const seen = now && place ? now : undefined;
  const grounds = useGrounds(seen && place);
  const floors = usePads(seen?.moods ? berth : undefined, areas, reduced);
  if (!seen || !place) return { floors, grounds: [], elements: null };
  const all = [...areas, ...floors];
  const host = areas.find((a) => a.address === place.of)?.id;
  return {
    floors,
    grounds: ["cube", ...grounds.map(({ id }) => id)],
    elements: (
      <Cube
        {...{ ...seen, list, services, areas: all, grounds, place, host }}
      />
    ),
  };
}

type Pad = ShownArea & { leaving?: boolean; onGone(): void };
/**
 * The tiles that a full floor gets for the assistant. They come out of the
 * ground while it flies there, and go back when it has left.
 */
function usePads(
  berth: Berth | undefined,
  areas: readonly Host[],
  reduced: boolean,
) {
  const [list, setList] = useState<Pad[]>([]);
  const counter = useRef(0);
  const pad = berth?.pad;
  const same = (a: Floor) =>
    pad &&
    a.x === pad.x &&
    a.z === pad.z &&
    a.elevation === pad.elevation &&
    a.width === pad.width;
  let now = list;
  if (list.some((one) => !one.leaving !== !!same(one)))
    now = list.map((one) => ({ ...one, leaving: !same(one) }));
  if (pad && !list.some(same)) {
    const id = `cube-pad-${++counter.current}`;
    const beside = areas.find((a) => a.address === berth?.of);
    const onGone = () => setList((old) => old.filter((one) => one.id !== id));
    now = [...now, { id, ...pad, beside, onGone }];
  }
  // Whatever takes their place is more important.
  const gone = (one: Pad) =>
    one.leaving && (reduced || areas.some((a) => overlap(one, a)));
  if (now.some(gone)) now = now.filter((one) => !gone(one));
  if (now !== list) setList(now);
  return now;
}

/** Tiles of the ground that can rise around the assistant. */
type Patch = { id: string; middle: Vec2 };
/**
 * It always has enough of them around it. When it goes far away it gets others,
 * and the last ones stay until its light is there.
 */
function useGrounds(at?: Pick<Berth, "x" | "z">) {
  const [list, setList] = useState<Patch[]>([]);
  const [first] = list;
  let now = list;
  const far = (patch: Patch) =>
    at &&
    Math.max(
      Math.abs(at.x - patch.middle[0]),
      Math.abs(at.z - patch.middle[1]),
    ) > near;
  if (!at) now = [];
  else if (!first || far(first)) {
    const n = Number(first?.id.split("-").at(-1) ?? 0) + 1;
    // Its mesh lies on whole cells.
    const middle: Vec2 = [Math.round(at.x), Math.round(at.z)];
    now = [{ id: `cube-ground-${n}`, middle }, ...list.slice(0, 1)];
  }
  if (now.length !== list.length || now[0] !== first) setList(now);
  const newest = now[0]?.id;
  useEffect(() => {
    const timer = setTimeout(
      () => setList((old) => (old.length > 1 ? old.slice(0, 1) : old)),
      1200,
    );
    return () => clearTimeout(timer);
  }, [newest]);
  return now;
}

/**
 * It goes along one axis of the grid and then along the other, and closes what
 * is `open` first.
 */
function useFlight({ x, z, elevation }: Berth, open: boolean) {
  const [at, go] = useState({ x, z, elevation });
  const [flies, fly] = useState(false);
  useEffect(() => {
    const there = { x, z, elevation };
    if (at.x === x && at.z === z) {
      fly(false);
      return go(there);
    }
    const both = Math.abs(at.x - x) > 1 && Math.abs(at.z - z) > 1;
    const first = both ? { ...there, z: at.z } : there;
    const leaves = open ? closesIn : 0;
    const turns = leaves + (both ? turnAfter : 0);
    fly(true);
    if (!leaves) go(first);
    const timers = [
      ...(leaves ? [setTimeout(() => go(first), leaves)] : []),
      ...(both ? [setTimeout(() => go(there), turns)] : []),
      setTimeout(() => fly(false), turns + arrivesIn),
    ];
    return () => timers.forEach(clearTimeout);
  }, [x, z, elevation]);
  return { at, flies };
}

/**
 * What of its moods can be seen. Something new that it does ends what became of
 * the last one. A voice does not, so it can say that it is done. It is only off
 * while nothing else is true.
 */
function seenOf({ moods, touch }: Assistant) {
  const seen = new Set(moods ?? []);
  const works = seen.has("thinking") || seen.has("working");
  if (works) seen.delete("failed");
  if (works || seen.has("waits") || touch === "reaches") seen.delete("done");
  if (seen.size > 1 || touch) seen.delete("asleep");
  return seen;
}
/** Whose light it gives to what is below it, the most important one first. */
const lights = [
  ["waits", light.waits],
  ["failed", light.failed],
  ["done", light.done],
  ["listening", light.you],
] as const;

/** True while it thinks and until its slices are home again. */
function useThought(thinks: boolean) {
  const [lasts, last] = useState(thinks);
  useEffect(() => {
    if (thinks) return last(true);
    const timer = setTimeout(() => last(false), settlesIn);
    return () => clearTimeout(timer);
  }, [thinks]);
  return thinks || lasts;
}

/** Its light on the ground below it, and the way of a voice. */
function CubeGround({
  patch: { id, middle },
  at,
  was,
  from,
  strength,
  levels,
  services,
}: {
  patch: Patch;
  at: Vec2;
  /** Where it was when these tiles were not there yet. */
  was: Vec2;
  from: Vec2;
  strength: number;
  levels: ReadonlyMap<Seen, number>;
  services: Services;
}) {
  const half = edge / 2;
  const [start] = useState(was);
  const { lead } = flight;
  const shared = { id, services };
  return (
    <>
      <Part
        id={id}
        glass="hover"
        services={services}
        tint={light.agent}
        lost={services.lost}
        shape={{
          shape: "tiles",
          bounds: {
            at: [middle[0] - patch / 2, -0.25, middle[1] - patch / 2],
            size: [patch, 0.25, patch],
          },
        }}
        voicePlace={[from[0] - middle[0], from[1] - middle[1]]}
        over={[start[0] - middle[0], start[1] - middle[1], 0, half]}
      />
      {at.map((to, i) => (
        <Moved
          key={i}
          {...{ ...shared, ...lead }}
          path={i ? "over.y" : "over.x"}
          to={to - middle[i]}
          from={start[i] - middle[i]}
        />
      ))}
      <Moved {...shared} path="over.z" to={strength} from={0} frequency={1.2} />
      {grounded.map((name) => (
        <Moved
          key={name}
          {...shared}
          path={moods[name]}
          to={levels.get(name) ?? 0}
          from={0}
          {...paceOf(name)}
        />
      ))}
    </>
  );
}
/** How fast it gets into a mood. */
const paceOf = (name: Seen) => ({
  frequency: name === "failed" ? 14 : name === "done" ? 1.2 : 2,
  damping: 1,
});

function Cube({
  list,
  services,
  areas,
  grounds,
  place: berth,
  host,
  ...now
}: Assistant & {
  list: Loud[];
  services: Services;
  areas: readonly Floor[];
  grounds: readonly Patch[];
  place: Berth;
  /** The floor that it is at. It stands higher together with that one. */
  host?: string;
}) {
  const state = useRef<{ open?: boolean; wide?: number; at?: Vec2 }>(
    {},
  ).current;
  const { touch, steps, away = [], back } = now;
  const { at: place, flies } = useFlight(berth, state.open === true);
  const at: Vec2 = [place.x, place.z];
  const { from = [at[0], at[1] + 8] } = now;
  const was = state.at ?? at;
  useEffect(() => {
    state.at = at;
  });
  const leaves = now.moods === null;
  const seen = seenOf(now);
  const thinks = useThought(seen.has("thinking"));
  const panel = flies ? undefined : now.panel;
  const { contract, reduced } = services;
  const data = useMemo(() => cubeMesh(), []);
  const piece = useMemo(() => cubeMesh(core), []);
  const half = edge / 2;
  const up = seen.has("asleep") ? hover.asleep : hover.usual;
  const focused = useContext(Focus) === host && host !== undefined;
  const y = place.elevation + up + half + (focused ? height.focus : 0);
  const [start] = useState({ x: at[0], y, z: at[1] });
  // While the connection is made, it only begins to listen.
  const levels = new Map<Seen, number>();
  for (const mood of seen)
    if (mood !== "connecting") levels.set(mood, 1);
    else if (!levels.has("listening")) levels.set("listening", connecting);
  const { lead } = flight;
  const both = ["cube", ...grounds.map(({ id }) => id)];
  const fly = { services, id: "cube" };
  // A page keeps its width while it closes.
  const wide = now.panel ? now.panel.width / edge : (state.wide ?? 2);
  const open = panel ? 1 : 0;
  Object.assign(state, { wide, open: open > 0 });
  // The axis that it leaves along first.
  const along = (path: "x" | "y" | "z", to: number, was: number) => (
    <>
      <Moved
        {...{ ...fly, ...lead, to }}
        path={`Transform.${path}`}
        from={was}
      />
      <Trail {...{ path, to, was, services }} />
    </>
  );
  // Only the floor right below it takes its light.
  const under = areas.find(
    (a) =>
      at[0] > a.x - 0.5 &&
      at[0] < a.x + a.width + 0.5 &&
      at[1] > a.z - 0.5 &&
      at[1] < a.z + a.depth + 0.5,
  );
  const [over, cross] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => cross(Boolean(under)), 250);
    return () => clearTimeout(timer);
  }, [under]);
  const moodLight = lights.find(([mood]) => seen.has(mood))?.[1] ?? light.agent;
  // At rest its light is hardly there. Light is for what happens.
  const strength =
    leaves || seen.has("asleep") ? 0 : seen.size || touch ? 1 : 0.4;
  const numbers: [path: Path, ...Move][] = [
    ["pull.x", open, 0, { frequency: 1.15, damping: 1 }],
    ["pull.y", wide, 2, { frequency: 20 }],
    ["pull.z", open, 0, { frequency: open ? 0.85 : 3, damping: 1 }],
    ["pull.w", seen.has("failed") ? 1 : 0, 0, springs.rise],
    ["reaches.x", touch === "answered" ? 1 : 0, 0, { frequency: 2.5 }],
    ["reaches.y", touch === "reaches" ? 1 : 0, 0, { frequency: 2.5 }],
    ["count.x", steps?.done ?? 0, 0, { frequency: 6 }],
    ["count.y", away.length, 0, { frequency: 8 }],
    ["count.z", steps?.running ? 1 : 0, 0, {}],
  ];
  return (
    <>
      {data && piece && (
        <>
          <Asset id="cube-mesh" data={data} encode={identity} kind={1} />
          <Asset id="cube-piece" data={piece} encode={identity} kind={1} />
        </>
      )}
      <Glass
        id="cube"
        services={services}
        glass="cube"
        mesh="cube-mesh"
        count={[0, 0, 0, start.y]}
        pull={[0, 2, 0, 0]}
        appear={reduced ? 1 : 0}
        think={reduced ? -1 : 0}
        place={{ x: start.x, y: start.y, z: start.z }}
      />
      {grounds.map((patch, i) => (
        <CubeGround
          key={patch.id}
          {...{ patch, at, was, from, services }}
          levels={levels}
          strength={over || i ? 0 : strength}
        />
      ))}
      {!reduced && (
        <Run
          key={leaves ? "leaves" : "built"}
          id={leaves ? "cube-leaves" : "cube-built"}
          contract={contract}
          targets={["cube"]}
          keys={{
            appear: leaves
              ? [
                  [0, 1],
                  [leaveSeconds, 0],
                ]
              : [
                  [0, 0],
                  [buildSeconds, 1],
                ],
          }}
        />
      )}
      {thinks && !reduced && (
        <Run
          id="cube-thinks"
          contract={contract}
          targets={["cube"]}
          looping
          keys={{
            think: [
              [0, 0],
              [thought.seconds, thought.moves],
            ],
          }}
        />
      )}
      {(Object.keys(moods) as Seen[]).map((name) => (
        <Moved
          key={name}
          id="cube"
          {...{ services, path: moods[name] }}
          to={levels.get(name) ?? 0}
          from={0}
          {...paceOf(name)}
        />
      ))}
      <Blink
        id="cube-blink"
        failed={seen.has("failed")}
        path="moods2.y"
        targets={["cube"]}
        services={services}
      />
      {along("x", at[0], start.x)}
      {along("y", y, start.y)}
      {along("z", at[1], start.z)}
      {areas.map((area) => (
        <Over
          key={area.id}
          id={area.id}
          at={[
            at[0] - area.x - area.width / 2,
            at[1] - area.z - area.depth / 2,
          ]}
          {...{ half, strength, services }}
          tint={moodLight}
        />
      ))}
      {numbers.map(([path, to, was, spring]) => (
        <Moved
          key={path}
          {...{ ...fly, path, to, ...spring }}
          damping={spring.damping ?? 1}
          from={was}
        />
      ))}
      {list.map((one, slot) => (
        <Pulse
          key={`${slot} ${both.join()}`}
          slot={slot}
          {...one}
          targets={both}
          services={services}
        />
      ))}
      {away.map((place, n) => (
        <Piece
          key={n}
          n={n}
          at={place}
          back={back}
          services={services}
          home={[
            at[0] + placeOfAway(n)[0],
            y + placeOfAway(n)[1],
            // While it thinks, the slice that they are from stays back.
            at[1] + placeOfAway(n)[2] - (seen.has("thinking") ? gap : 0),
          ]}
        />
      ))}
      <Panel
        services={{ ...services, font: now.font ?? "", icons: now.icons }}
        panel={panel}
        role={seen.has("waits") ? "waits" : undefined}
        at={[at[0] + half + 1, y - half, at[1] + half]}
      />
    </>
  );
}
/** How far the last slice is behind the first along one axis. */
function Trail({
  path,
  to,
  was,
  services,
}: {
  path: "x" | "y" | "z";
  to: number;
  was: number;
  services: Services;
}) {
  const { lead, last } = flight;
  const { reduced } = services;
  if (reduced) return null;
  const on = (sign: "" | "-"): Target[] => [["cube", `${sign}trail.${path}`]];
  return (
    <>
      <Spring to={to} from={was} {...lead} drives={on("-")} />
      <Spring to={to} from={was} {...last} drives={on("")} />
    </>
  );
}
