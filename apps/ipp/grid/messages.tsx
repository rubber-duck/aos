// What happens between actors, as light on the ground, see ways.ts. A message
// that wants no answer passes and is over. A question leaves an open mark with
// its sender and presses the door of its receiver down, and a line joins them
// until the answer takes both back. One that is refused breaks the door, and if
// nobody knows the line comes apart. A transfer is a row of lit tiles from its
// beginning to its end.
//
// A light that runs and the line that stays are ways of their own. So several
// questions from one floor to another share a line, and each sends its light
// over it. What the ground keeps of all these lights is in warmth.tsx.
//
// An actor without a floor is one tile of the ground. It rises when it takes
// part and lies down when nothing is open with it.
//
// IPP's clock moves the lights. The clock of this actor only decides what is
// shown next, so nothing looks wrong when it is late.
import {
  type ComponentProps,
  type Ref,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { springs, strength } from "../web/language.mjs";
import type { Signal } from "../world/room";
import type { Area } from "../world/world-manager";
import { light } from "./controls.tsx";
import { columnBits } from "./waiting.ts";
import { useDriven } from "./drive.tsx";
import { Mark } from "./mark.tsx";
import type { Role } from "./shade.ts";
import type { Edge, Floor, Rect, Services, Vec4 } from "./types.ts";
import { useWarmth } from "./warmth.tsx";
import { partsOf, Way } from "./way.tsx";
import { bar, spacing, tail, wayHeads, wayKinds } from "./way-glass.ts";
import {
  isBlocked,
  isClear,
  measure,
  tileOf,
  type Way as WayData,
  wayOf,
} from "./ways.ts";

type By = NonNullable<Signal["by"]>;
type Start = Extract<Signal, { from: string }>;
type End = Exclude<Signal, Start>;
/** How something ends, and whose light says so. */
type Ending = { kind: End["kind"]; by: By };
/** One question, one transfer or a few messages. */
type Ask = {
  id: string;
  /** It is over, but that is shown once its light has arrived. */
  ending?: Ending;
  landed: boolean;
  /** When its light arrives, as performance.now() counts. */
  lands: number;
};
/** One that may be over already. */
type Begun = Start & Pick<Ask, "ending">;
type Shine = { id: string; look: "point" | "bar"; by: By; count: number };
type Phase =
  | "out"
  | "there"
  | "back"
  | "closed"
  | "failed"
  | "mended"
  | "lost"
  | "gone";
type Letter = "answered" | "failed" | "lost" | "gone";
/** What is under way between two actors, see `start`. */
type Sent = Pick<Start, "kind" | "from" | "to"> & {
  id: string;
  by: By;
  asks: Ask[];
  resting: boolean;
  way: WayData;
  /** The floors of actors that have none. */
  tiles: Floor[];
  /** Even its best way runs through a floor. */
  walled: boolean;
  phase: Phase;
  lights: Shine[];
  landed: number;
  heard: number;
  shone: number;
  /** How a transfer ended. */
  ending?: End["kind"];
  /** What became of the mark at its sender. */
  letter?: Letter;
  answeredBy?: By;
  /** The user carries one of its floors. */
  held?: boolean;
};
type MarkLook = Pick<
  ComponentProps<typeof Mark>,
  "by" | "inside" | "look" | "flash"
>;
type MessageProps = { message: Sent; services: Services };
/** What the World calls, see `useMessages`. */
export type Messages = {
  send(signals: Signal[]): number;
  follow(): void;
  seen(id?: string): void;
};

const { trace, steady } = strength;
/** How long an answer is shown, and how long a mark takes to go. */
const shownSeconds = 3.2,
  goneSeconds = 1.4;
/** The mark is to be seen for a moment before an early answer sets off. */
const settling = 0.12;
/** Neighbors in the row of a transfer light up this far apart. */
const streamPace = 0.04;

/** The seconds that a light of `count` messages takes, or a transfer. */
export function timesOf(
  way: WayData,
  { kind, count = 1 }: { kind?: Start["kind"]; count?: number },
) {
  const { up, whole, speed } = measure(way);
  if (kind === "stream") {
    const seconds = (whole + 1.2) * streamPace;
    return { up, end: whole - up, whole, speed, there: seconds, seconds };
  }
  const train = (count - 1) * spacing;
  return {
    up,
    end: whole - up,
    whole,
    speed,
    there: whole / speed,
    seconds: (whole + train + tail + 1) / speed,
  };
}
// A train that is longer than its way could not be seen as a whole, so its end
// would leave before its beginning has arrived.
const trainOf = (way: WayData, count: number) =>
  Math.min(count, 1 + Math.floor(measure(way).whole / spacing));

/** One light that runs: a point with a tail, or the bar of an answer. */
function Light({
  id,
  way,
  look,
  by,
  count,
  services,
}: Shine & { way: WayData; services: Services }) {
  const { up, end, speed, seconds } = timesOf(way, { count });
  const [from, to] =
    look === "bar" ? [end, -up - bar - 0.8] : [-up, seconds * speed - up];
  const place = useDriven(services, to, { from, pace: speed });
  return (
    <>
      <Way
        id={id}
        way={way}
        services={services}
        tint={light[by]}
        head={[wayHeads[look], count, spacing]}
        run={[place.value, -up - 99, 0, 0]}
      />
      {place.drive(partsOf(id).map((part) => [part, "run.x"]))}
    </>
  );
}

const over = new Set<Phase>(["closed", "gone", "mended"]);
const back = new Set<Phase>(["back", "closed", "failed", "mended"]);
/**
 * The line for as long as something is open. It follows the first light there
 * and goes with the last one back.
 */
function Line({ message, services }: MessageProps) {
  const { id, way, phase, by, resting, held } = message;
  const { up, end, speed } = timesOf(way, message);
  const failed = phase === "failed" || phase === "mended";
  const level = useDriven(
    services,
    held || over.has(phase) ? 0 : phase === "lost" ? steady : trace,
    { ...springs.cool, from: resting ? 0 : steady },
  );
  const reach = useDriven(services, back.has(phase) ? -up : end, {
    from: resting ? end : -up,
    pace: speed,
  });
  const apart = useDriven(services, phase === "lost" ? 0.6 : 0, {
    frequency: 0.45,
    damping: 1,
  });
  const wide = useDriven(services, failed ? 0.95 : 0, springs.rise);
  const stop = useDriven(services, phase === "failed" && !held ? 0.42 : 0, {
    ...springs.cool,
    ...(phase === "failed" && { strike: 1, at: 1.5 }),
  });
  const parts = partsOf(id);
  return (
    <>
      <Way
        id={id}
        way={way}
        services={services}
        tint={light[by]}
        trail={light[by]}
        head={[wayHeads.none, 1, spacing]}
        run={[0, reach.value, apart.value, level.value]}
        lost={services.lost}
        stop={[wide.value, stop.value]}
      />
      {reach.drive(parts.map((part) => [part, "run.y"]))}
      {apart.drive(parts.map((part) => [part, "run.z"]))}
      {level.drive(parts.map((part) => [part, "run.w"]))}
      {wide.drive([[id, "stop.x"]])}
      {stop.drive([[id, "stop.y"]])}
    </>
  );
}

const streamLight: Partial<Record<End["kind"], Role>> = {
  failed: "failed",
  lost: "glass",
};
/** The tiles of a transfer. They light up and go dark from its beginning. */
function Stream({ message, services }: MessageProps) {
  const { id, way, by, phase, ending, resting, held } = message;
  const { up, end } = timesOf(way, message);
  const pace = 1 / streamPace;
  const all = end + 1.2;
  const lit = useDriven(services, all, { from: resting ? all : -up, pace });
  const dark = useDriven(services, over.has(phase) || held ? all : -up, {
    from: -up,
    pace,
  });
  const parts = partsOf(id);
  return (
    <>
      <Way
        id={id}
        way={way}
        services={services}
        kind={wayKinds.stream}
        tint={light[(ending && streamLight[ending]) ?? by]}
        run={[lit.value, dark.value, 0, 0]}
        lost={services.lost}
      />
      {lit.drive(parts.map((part) => [part, "run.x"]))}
      {dark.drive(parts.map((part) => [part, "run.y"]))}
    </>
  );
}

function Message({ message, services }: MessageProps) {
  const { id, way, kind, phase, lights, landed, resting, held } = message;
  const Rest = { ask: Line, stream: Stream, tell: undefined }[kind];
  const arrived = kind === "tell" ? landed : phase !== "out";
  const calm = resting && !message.heard;
  return (
    <>
      {Rest && <Rest message={message} services={services} />}
      {!services.reduced &&
        !held &&
        lights.map(({ id: own, ...one }) => (
          <Light key={own} id={own} way={way} services={services} {...one} />
        ))}
      <Mark
        id={`${id}-from`}
        services={services}
        end={way.start}
        calm={calm}
        {...letterOf(message)}
      />
      {(arrived || (kind === "stream" && phase !== "gone")) && (
        <Mark
          id={`${id}-to`}
          services={services}
          end={way.end}
          calm={calm}
          {...takenOf(message)}
        />
      )}
    </>
  );
}

const streamLook = ({ by, phase, ending }: Sent): MarkLook =>
  phase !== "closed"
    ? { by, look: "full" }
    : ending === "failed"
      ? { by: "failed", look: "crossed" }
      : ending === "lost"
        ? { by: "glass", look: "apart" }
        : { by, look: "gone" };
// The mark at the sender. The lip of its tile left as light, so it is open, and
// the answer is what was missing.
function letterOf(message: Sent): MarkLook {
  const { kind, by, answeredBy = by, letter, heard, held } = message;
  if (held || letter === "gone") return { by, look: "gone" };
  if (kind === "tell") return { by, look: "gone", flash: 1 };
  if (kind === "stream") return streamLook(message);
  const looks: Record<Exclude<Letter, "gone">, MarkLook> = {
    answered: { by, inside: answeredBy, look: "full" },
    failed: { by: "failed", look: "crossed" },
    lost: { by: "glass", look: "apart" },
  };
  return letter ? looks[letter] : { by, look: "open", flash: heard };
}
// The mark at the receiver.
function takenOf(message: Sent): MarkLook {
  const { kind, phase, by, answeredBy = by, landed, letter, held } = message;
  if (held) return { by, look: "gone" };
  if (kind === "tell")
    return phase === "gone"
      ? { by, look: "gone" }
      : { by, look: "taken", flash: landed };
  if (kind === "stream")
    return letter === "gone" ? { by, look: "gone" } : streamLook(message);
  const looks: Partial<Record<Phase, MarkLook>> = {
    there: { by, look: "taken", flash: landed },
    // The answer leaves here.
    back: { by: answeredBy, look: "gone", flash: "back" },
    failed: { by: "failed", look: "taken" },
    lost: { by: "glass", look: "apart" },
  };
  return looks[phase] ?? { by, look: "gone" };
}

const edges: Edge[] = ["front", "right", "back", "left"];
const samePlace = (a: Floor, b: Floor) =>
  (["x", "z", "width", "depth", "elevation"] as const).every(
    (name) => a[name] === b[name],
  );
const isBeginning = (signal: Signal): signal is Start =>
  ["ask", "tell", "stream"].includes(signal.kind);
const isOpen = ({ phase }: Sent) => phase === "out" || phase === "there";
/** Joins what goes the same way or ends in the same manner. */
function joined<One>(list: One[], nameOf: (one: One) => string) {
  const groups = new Map<string, One[]>();
  for (const one of list) {
    const name = nameOf(one);
    groups.set(name, [...(groups.get(name) ?? []), one]);
  }
  return [...groups.values()];
}

type State = {
  list: Sent[];
  unseen: Map<string, Start>;
  areas: Area[];
  warmth: ReturnType<typeof useWarmth>;
  serial: number;
  timers: Set<ReturnType<typeof setTimeout>>;
  /** The floor that the user looks at. */
  seen?: string;
};
/**
 * Keeps what is under way. `send` in `handle` takes a list of messages, see
 * `Signal` in world/room.ts. The result has the elements to draw, the `floors`
 * of actors that have none of their own, and what the floors show of it: which
 * doors are down and which tiles hold a mark.
 */
export function useMessages(
  handle: Ref<Messages>,
  services: Services,
  areas: Area[],
) {
  const [list, setList] = useState<Sent[]>([]);
  const warmth = useWarmth(services, areas);
  const state = useRef<State>({
    list: [],
    // Questions between two actors that both have no floor yet.
    unseen: new Map(),
    areas,
    warmth,
    serial: 0,
    timers: new Set(),
  }).current;
  Object.assign(state, { areas, warmth });
  const { reduced } = services;
  const commands = useMemo((): Messages => {
    const draw = () => setList(state.list.map((one) => ({ ...one })));
    const wait = (seconds: number, then: () => void) => {
      const timer = setTimeout(() => {
        state.timers.delete(timer);
        then();
        draw();
      }, 1000 * seconds);
      state.timers.add(timer);
    };
    const remove = (one: Sent) => {
      state.list = state.list.filter((m) => m !== one);
    };
    const floorOf = (address: string) =>
      state.areas.find((a) => a.address === address || a.owner === address);
    // What gets through a door mends it.
    function mend({ end }: { end: { area: { id: string }; edge: Edge } }) {
      for (const one of state.list) {
        if (one.phase !== "failed" || one.way.end.area.id !== end.area.id)
          continue;
        if (one.way.end.edge !== end.edge) continue;
        one.phase = "mended";
        wait(goneSeconds, () => remove(one));
      }
    }
    /** Lets a light run and calls `then` when it has arrived. */
    function shine(
      one: Sent,
      look: Shine["look"],
      by: By,
      count: number,
      then: () => void,
    ) {
      const train = trainOf(one.way, count);
      const { there, seconds } = timesOf(one.way, { count: train });
      const light = {
        id: `${one.id}-light-${++one.shone}`,
        look,
        by,
        count: train,
      };
      one.lights = [...one.lights, light];
      wait(reduced ? 0 : there, () => {
        if (!one.tiles.length) state.warmth.add(one.way, count);
        then();
      });
      wait(seconds, () => {
        one.lights = one.lights.filter((l) => l !== light);
      });
      return seconds;
    }

    /** The way between two actors, and a tile for one that has no floor. */
    function place(from: string, to: string, stream: boolean) {
      let [a, b]: (Floor | undefined)[] = [from, to].map(floorOf);
      if (a === b) return;
      const known = state.list.flatMap((m) => m.tiles);
      const all = [...state.areas, ...known];
      const tiles: Floor[] = [];
      const tileFor = (address: string, near: Rect) => {
        const old = known.find((t) => t.id === `tile/${address}`);
        const tile =
          old && isClear(old, state.areas) ? old : tileOf(address, near, all);
        tiles.push(tile);
        return tile;
      };
      a ??= b && tileFor(from, b);
      b ??= a && tileFor(to, a);
      if (!a || !b) return;
      const used = state.list
        .filter(({ phase }) => phase !== "failed" && !over.has(phase))
        .map((m) => m.way);
      const way = wayOf({ from: a, to: b, stream }, [...all, ...tiles], used);
      return { way, tiles, walled: isBlocked(way, state.areas) };
    }

    /**
     * Begins with messages that go the same way. The ones that are `resting`
     * had begun before, so no light runs. With `alone` they share no line.
     */
    function start(signals: Begun[], alone = false): number {
      const [{ kind, from, to, by = "agent", resting = false }] = signals;
      const count = signals.reduce((n, signal) => n + (signal.count ?? 1), 0);
      const asks = signals.map(
        ({ id, ending }): Ask => ({
          id,
          ending,
          landed: resting,
          lands: 0,
        }),
      );
      let one: Sent | false | undefined =
        kind === "ask" &&
        !alone &&
        state.list.find(
          (m) => m.kind === kind && m.from === from && m.to === to && isOpen(m),
        );
      if (one) {
        one.asks = [...one.asks, ...asks];
        if (by === "you") one.by = by;
      } else {
        const placed = place(from, to, kind === "stream");
        if (!placed) {
          if (kind !== "tell")
            for (const signal of signals) state.unseen.set(signal.id, signal);
          return 0;
        }
        one = {
          id: `message-${++state.serial}`,
          ...{ kind, from, to, by, asks, resting, ...placed },
          phase: resting ? "there" : "out",
          lights: [],
          // How many lights have arrived, and how many answers came back while
          // others were still open.
          landed: 0,
          heard: 0,
          shone: 0,
        };
        state.list.push(one);
      }
      const settled = () => {
        for (const ask of asks) {
          ask.landed = true;
          const { ending } = ask;
          if (ending) wait(settling, () => settle([{ id: ask.id, ...ending }]));
        }
      };
      if (resting) {
        settled();
        return shownSeconds;
      }
      const { there } = timesOf(one.way, one);
      const lands = performance.now() + (reduced ? 0 : 1000 * there);
      for (const ask of asks) ask.lands = lands;
      if (kind === "stream") {
        wait(reduced ? 0 : there, () => {
          if (one.phase === "out") one.phase = "there";
          settled();
        });
        return there + shownSeconds;
      }
      const seconds = shine(one, "point", by, count, () => {
        mend(one.way);
        one.landed++;
        if (one.phase === "out") one.phase = "there";
        if (kind !== "tell") return settled();
        const last = Math.max(0, ...one.lights.map((l) => l.count - 1));
        wait(shownSeconds / 3 + last * 0.05, () => {
          one.phase = "gone";
          wait(goneSeconds, () => remove(one));
        });
      });
      return seconds + shownSeconds;
    }

    /** For how long the end of a question or a transfer is to be seen. */
    function lengthOf(one: Sent, kind: End["kind"]) {
      const { there, seconds } = timesOf(one.way, one);
      if (one.kind !== "stream") return there + shownSeconds + goneSeconds;
      return seconds + (kind === "close" ? 0 : shownSeconds) + goneSeconds;
    }
    /** Ends questions or transfers that all end in the same manner. */
    function settle(signals: End[]) {
      const [{ kind, by = "agent" }] = signals;
      const now: [Sent, Ask][] = [];
      let longest = 0;
      for (const { id } of signals) {
        state.unseen.delete(id);
        const one = state.list.find(
          (m) => isOpen(m) && m.asks.some((ask) => ask.id === id),
        );
        const ask = one?.asks.find((ask) => ask.id === id);
        if (!one || !ask) continue;
        // What happened before its light has arrived is shown after that.
        if (kind !== "close" || one.kind === "stream")
          if (!ask.landed) {
            ask.ending = { kind, by };
            const left = Math.max(0, (ask.lands - performance.now()) / 1000);
            longest = Math.max(longest, left + settling + lengthOf(one, kind));
            continue;
          }
        now.push([one, ask]);
      }
      for (const group of joined(now, ([one]) => one.id)) {
        const [[one]] = group;
        const ending = group.map(([, ask]) => ask);
        longest = Math.max(longest, end(one, ending, kind, by));
      }
      return longest;
    }
    function end(one: Sent, asks: Ask[], kind: End["kind"], by: By): number {
      const left = one.asks.filter((ask) => !asks.includes(ask));
      if (one.kind === "stream") {
        one.phase = "closed";
        one.ending = kind;
        const seconds = lengthOf(one, kind);
        wait(seconds - goneSeconds, () => {
          one.letter = "gone";
        });
        wait(seconds, () => remove(one));
        return seconds;
      }
      if (left.length) {
        one.asks = left;
        if (kind === "answer")
          return shine(one, "bar", by, 1, () => {
            one.heard++;
          });
        if (kind === "close") return 0;
        // The others are still open. So this one ends on a way of its own.
        const { from, to } = one;
        const own = asks.map(({ id }): Begun => {
          const ending = { kind, by };
          return {
            id,
            kind: "ask",
            from,
            to,
            by: one.by,
            resting: true,
            ending,
          };
        });
        return start(own, true) + shownSeconds;
      }
      const leave = () => {
        one.letter = "gone";
        wait(goneSeconds, () => one.phase !== "failed" && remove(one));
      };
      const { there } = timesOf(one.way, one);
      if (kind === "answer") {
        one.phase = "back";
        one.answeredBy = by;
        shine(one, "bar", by, 1, () => {
          one.letter = "answered";
          one.phase = "closed";
          wait(shownSeconds, leave);
        });
      } else if (kind === "failed") {
        // One broken door says it for all that failed there.
        mend(one.way);
        one.phase = "failed";
        wait(reduced ? 0 : there, () => {
          one.letter = "failed";
          wait(shownSeconds, () => {
            leave();
            const { area } = one.way.end;
            if (one.tiles.includes(area) || state.seen === area.id)
              mend(one.way);
          });
        });
      } else if (kind === "lost") {
        one.phase = "lost";
        one.letter = "lost";
        wait(shownSeconds, () => {
          one.phase = "gone";
          leave();
        });
      } else {
        // This screen can not follow it any longer. That is no news.
        one.phase = "gone";
        leave();
        return goneSeconds;
      }
      return lengthOf(one, kind);
    }

    /** Takes everything along that belongs to floors which have changed. */
    function follow() {
      let changed = false;
      for (const one of [...state.list]) {
        const floors = [one.from, one.to].map(floorOf);
        const held = floors.some((floor) => floor?.held);
        if (held !== !!one.held) {
          one.held = held;
          changed = true;
        }
        if (held) continue;
        const { start: out, end: into } = one.way;
        const stays = [out.area, into.area].every((area, i) =>
          one.tiles.includes(area)
            ? !floors[i] && isClear(area, state.areas)
            : floors[i] && samePlace(floors[i], area),
        );
        if (stays && (one.walled || !isBlocked(one.way, state.areas))) continue;
        changed = true;
        remove(one);
        if (one.kind === "tell" || !isOpen(one)) continue;
        const { kind, from, to, by } = one;
        const signal = { kind, from, to, by, resting: true };
        start(one.asks.map(({ id, ending }) => ({ ...signal, id, ending })));
      }
      for (const signal of [...state.unseen.values()]) {
        if (!floorOf(signal.from) && !floorOf(signal.to)) continue;
        state.unseen.delete(signal.id);
        start([{ ...signal, resting: true }]);
        changed = true;
      }
      if (changed) draw();
    }
    /** A question that is told again has got another end, or it is known. */
    function isNews({ id, from, to }: Start) {
      state.unseen.delete(id);
      const old = state.list.find(
        (m) => isOpen(m) && m.asks.some((ask) => ask.id === id),
      );
      if (!old) return true;
      if (old.from === from && old.to === to) return false;
      old.asks = old.asks.filter((ask) => ask.id !== id);
      if (!old.asks.length) remove(old);
      return true;
    }
    return {
      /** Returns for how many seconds something moves. */
      send(signals) {
        let longest = 0;
        const begins = signals.filter(isBeginning).filter(isNews);
        const same = ({ kind, from, to, by, resting, id }: Start) =>
          JSON.stringify([
            kind,
            from,
            to,
            by,
            resting,
            kind === "stream" && id,
          ]);
        for (const group of joined(begins, same))
          longest = Math.max(longest, start(group));
        const ends = signals.filter((signal) => !isBeginning(signal));
        for (const group of joined(ends, ({ kind, by }) => `${kind} ${by}`))
          longest = Math.max(longest, settle(group));
        draw();
        return longest;
      },
      follow,
      /** The user looks at the floor `id`, so its broken doors mend, or at none. */
      seen(id) {
        state.seen = id;
        if (!id) return;
        for (const edge of edges) mend({ end: { area: { id }, edge } });
        draw();
      },
    };
  }, [state, reduced]);
  useImperativeHandle(handle, () => commands, [commands]);
  useEffect(() => commands.follow(), [commands, areas]);

  const floors = new Map<string, Floor & { used: boolean }>();
  for (const { tiles, phase, letter } of list)
    for (const tile of tiles)
      floors.set(tile.id, {
        ...tile,
        used:
          floors.get(tile.id)?.used || !(phase === "gone" || letter === "gone"),
      });
  const doors = new Map<string, Vec4>(),
    marked = new Map<string, number[]>();
  for (const { kind, way, phase, held } of list) {
    if (held) continue;
    const { area, edge } = way.end;
    const door =
      phase === "failed" ? 2 : phase === "there" && kind !== "stream" ? 1 : 0;
    const of = doors.get(area.id) ?? [0, 0, 0, 0];
    of[edges.indexOf(edge)] = Math.max(of[edges.indexOf(edge)], door);
    doors.set(area.id, of);
    for (const end of kind === "stream" ? [way.start, way.end] : [way.start]) {
      if (end.edge !== "front") continue;
      marked.set(end.area.id, [...(marked.get(end.area.id) ?? []), end.tile]);
    }
  }
  return {
    floors: [...floors.values()],
    doorsOf: (id: string) => doors.get(id),
    heldOf: (id: string) => columnBits(marked.get(id) ?? []),
    grounds: [
      ...warmth.grounds,
      ...list.flatMap(({ id, kind }) => (kind === "tell" ? [] : partsOf(id))),
    ],
    elements: [
      ...warmth.elements,
      ...list.map((message) => (
        <Message key={message.id} message={message} services={services} />
      )),
    ],
  };
}
