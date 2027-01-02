// What a control stands on where it is only a rectangle, in a window, in Chat,
// on a Stage and in the Shell, and the cells of progress. The theme says how
// they look. Here they move from one state to the next on IPP's clock, which
// only changes values of their paint: nothing here leaves its place.
import { useEffect, useState, useSyncExternalStore } from "react";
import { Children, Entity, usePlotSkin } from "@ipp/react";
import { Box, Layout, Paint, Skin, Style } from "@ipp/react/gui";
import { useGuiKit } from "@ipp/react/gui-kit";
import { springs, strength } from "../web/language.mjs";
import { leadTail, leadWay } from "../web/lead.mjs";
import { meterAt, meterHears, meterPace, meterTo } from "../web/meter.mjs";
import { cellFlags, kinds } from "./cyber-paint.ts";
import {
  type Finish,
  groundOf,
  isControl,
  type Kit,
  type ThemeName,
} from "./cyber-theme.ts";
import { type Path, Run, Spring, useDriven } from "./drive.tsx";
import type { LeadPart, Part, Place, Steps } from "./parts.ts";
import type { Contract, Vec3, Vec4 } from "./types.ts";

/** What shows a `part` of this size. */
type Shown<Of> = {
  id: string;
  part: Of;
  width: number;
  height: number;
  reduced: boolean;
};

/**
 * A part with the light of the theme `look` and paint `values` of its own. IPP
 * adds to these what the springs of a part contribute, and loses that when the
 * row is written again. So a part keeps the values that it started with.
 */
export function Row({ look, values }: { look: ThemeName; values: Vec4 }) {
  const kit: Kit = useGuiKit();
  const [parts] = useState(() => {
    const { contract } = kit;
    const part = contract.guiPaintPartIndex({ part: "background" });
    return contract.GuiSkin.encodeParts({
      nextSlot: 1,
      rows: new Map([[0, { part, paint_data: values }]]),
    });
  });
  return <Skin theme={kit.theme(look)} parts={parts} />;
}

/** The paint values of what `groundOf` gives. */
export const valuesOf = ({
  kind,
  front,
  light,
  place,
}: Record<"kind" | "front" | "light" | "place", number>): Vec4 => [
  kind,
  front,
  light,
  place,
];

/**
 * Takes a paint value of the part `id`, such as "paint.w", from the one that it
 * started with to another. With a new `strike` it goes on from `at`. Nothing is
 * there to move it before it changes for the first time, and without motion it
 * is there at once.
 */
export function Value({
  id,
  path,
  from,
  to,
  spring,
  strike,
  at,
  reduced,
}: {
  id: string;
  path: Path;
  from: number;
  to: number;
  spring: { frequency: number; damping: number };
  strike?: unknown;
  at?: number;
  reduced?: boolean;
}) {
  const [used, setUsed] = useState(false);
  if (!used && (to !== from || strike !== undefined)) setUsed(true);
  if (!used) return null;
  return (
    <Spring
      {...{ from, to, ...spring }}
      strike={reduced ? to : strike}
      at={reduced ? to : at}
      drives={[[id, path]]}
    />
  );
}

/**
 * How often `key` has changed since this is there, or undefined if it never has,
 * and whether `other` changed together with it the last time.
 */
function useChanges(key: string, other: string) {
  const [seen, setSeen] = useState<{
    key: string;
    other: string;
    count?: number;
    both?: boolean;
  }>({ key, other });
  if (seen.key !== key)
    setSeen({
      key,
      other,
      count: (seen.count ?? 0) + 1,
      both: seen.other !== other,
    });
  else if (seen.other !== other) setSeen({ ...seen, other });
  return seen;
}

// How long the light of a result needs to go, once nothing is left to say.
const faded = 2500;

/**
 * The ground of a control. `press` in its part says what became of a press, see
 * `shows`: it goes down with it and only comes up with the result. While it is
 * held, `done` and the like show the steps of the work in the hole.
 */
export function Ground({ id, part, width, height, reduced }: Shown<Part>) {
  const { finish, press, x, y } = part;
  if (!isControl(finish)) throw Error(`Nothing stands on a "${finish}"`);
  const now = groundOf({ finish, press });
  // What waits for the user gets warm, here as on a floor.
  const warms = finish === "flag" || finish === "attention";
  const [first] = useState(warms && !reduced ? { ...now, light: 0 } : now);
  // Its last result, for as long as there is still light of it.
  const [last, setLast] = useState(press);
  if (press && press !== last) setLast(press);
  useEffect(() => {
    if (press || !last) return;
    const timer = setTimeout(setLast, faded);
    return () => clearTimeout(timer);
  }, [press, last]);
  // An outline in pieces is no light that could fade.
  const look = press ?? (last === "unknown" ? undefined : last) ?? finish;
  // In another place it is another control, which is as it is.
  const { count: strike, both: other } = useChanges(press ?? "", `${x},${y}`);
  const light = press === "done" && !other ? strength.fresh : now.light;
  return (
    <>
      <Layout kind={0} width={width} height={height} />
      <Row look={look} values={valuesOf(first)} />
      <Children>
        <Entity id={`${id}-press`}>
          <Value
            id={id}
            path="paint.z"
            from={first.light}
            to={now.light}
            spring={warms && !press ? springs.turn : springs.cool}
            strike={strike}
            at={press && light}
            reduced={reduced}
          />
          <Value
            id={id}
            path="paint.w"
            from={first.place}
            to={now.place}
            spring={springs.press}
            strike={strike}
            at={other ? now.place : undefined}
            reduced={reduced}
          />
        </Entity>
        {press === "held" && part.done !== undefined && (
          <Entity id={`${id}-steps`}>
            <Style x={6} y={height - 8} layer={1} />
            <Cells
              id={`${id}-steps`}
              part={part}
              width={width - 12}
              height={4}
              reduced={reduced}
            />
          </Entity>
        )}
      </Children>
    </>
  );
}

/**
 * Progress in the cells that a floor shows its steps with: `done` of `total`,
 * or of an unknown number. A `total` of 1 stands for a share. What is only
 * `claimed`, and not seen by AOS itself, is weaker and does not move.
 */
export function Cells({ id, part, width, height, reduced }: Shown<Steps>) {
  const { done = 0, total = 0 } = part;
  const flags = (
    Object.entries(cellFlags) as [keyof typeof cellFlags, number][]
  ).reduce((sum, [name, flag]) => sum + (part[name] ? flag : 0), 0);
  const [first] = useState<Vec3>([done, total, flags]);
  const step = `${done} ${!!part.failed}`;
  const { count: strike, both: fresh } = useChanges(`${step} ${flags}`, step);
  const still = reduced || part.claimed;
  return (
    <>
      <Layout kind={0} width={width} height={height} />
      <Row look="cells" values={[kinds.cells, ...first]} />
      <Children>
        <Entity id={`${id}-count`}>
          <Value
            id={id}
            path="paint.y"
            from={first[0]}
            to={done}
            spring={springs.steps}
            reduced={still}
          />
          <Value
            id={id}
            path="paint.z"
            from={first[1]}
            to={total}
            spring={springs.steps}
            reduced
          />
          {/* The newest step is bright at first, also one that failed. */}
          <Value
            id={id}
            path="paint.w"
            from={first[2]}
            to={flags}
            spring={springs.cool}
            strike={strike}
            at={flags + (fresh ? 0.99 : 0)}
            reduced={still}
          />
        </Entity>
      </Children>
    </>
  );
}

/** A sound that a meter shows. Each one has another `n`. */
type Hit = { level: number; n: number };
/**
 * A stack of lamps behind one glass that is as high as its scale, like the meter
 * of an old amplifier. `value` is the share that is lit, and `hit` is a sound
 * that it shows before it falls back to that. All of them move alike, see
 * web/meter.mjs.
 */
export function Meter({
  id,
  part,
  width,
  height,
  reduced,
  value,
  hit,
}: Shown<{ finish: Finish }> & { value: number; hit?: Hit }) {
  const [first] = useState(value);
  const [seen, setSeen] = useState({ ...meterAt(value), hit });
  let now = seen;
  if (seen.to !== value || seen.hit !== hit) {
    const change = { to: value, ...(hit && { hit: hit.level }) };
    now = { ...meterTo(seen, change, performance.now()), hit };
    setSeen(now);
  }
  // Without motion it only shows how high it is now.
  const shown = Math.max(value, hit?.level ?? 0);
  const from = reduced ? [shown, shown, 0] : [first, first, first];
  const falls = (path: Path, start: number, at: number) => (
    <Spring
      from={1 + start}
      to={1 + value}
      at={1 + at}
      strike={now.hits || undefined}
      pace={meterPace}
      drives={[[id, path]]}
    />
  );
  return (
    <>
      <Layout kind={0} width={width} height={height} />
      <Row
        look={part.finish}
        values={[kinds.mark, 1 + from[0], 1 + from[1], from[2]]}
      />
      {!reduced && (
        <Children>
          <Entity id={`${id}-level`}>
            {falls("paint.y", first, now.level)}
            {falls("paint.z", first, now.peak)}
            <Spring
              from={first}
              to={now.top}
              jumps
              drives={[[id, "paint.w"]]}
            />
          </Entity>
        </Children>
      )}
    </>
  );
}
/** The bar of a chart that has a scale. */
export const Bar = ({
  part,
  ...props
}: Shown<{ finish: Finish; value: number }>) => (
  <Meter {...props} part={part} value={Math.max(0, Math.min(1, part.value))} />
);

/**
 * The last sound of each one who talks, for meters that fall by themselves. A
 * sound that the meter would not show changes nothing.
 */
export function createLevels() {
  const listeners = new Set<() => void>();
  const all = new Map<
    string,
    { meter: ReturnType<typeof meterAt>; hit: Hit }
  >();
  return {
    get: (who: string) => all.get(who)?.hit,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    hear(who: string, level: number) {
      const { meter, hit } = all.get(who) ?? { meter: meterAt(0) };
      const now = performance.now();
      // The first silence counts too: without motion the lamps go out with it.
      if (!meterHears(meter, level, now) && (level || !hit?.level)) return;
      all.set(who, {
        meter: level ? meterTo(meter, { to: 0, hit: level }, now) : meter,
        hit: { level, n: (hit?.n ?? 0) + 1 },
      });
      for (const listener of listeners) listener();
    },
  };
}
export type Levels = ReturnType<typeof createLevels>;
/** How loud the one is whose voice the `part` shows. */
export function VoiceMeter({
  levels,
  part,
  ...props
}: Shown<{ finish: Finish; voice: string }> & { levels?: Levels }) {
  const read = () => levels?.get(part.voice);
  const hit = useSyncExternalStore(levels?.subscribe ?? never, read, read);
  return <Meter {...props} part={part} value={0} hit={hit} />;
}
const never = () => () => {};

const edges = "xyzw";
/**
 * The line around what has the focus. It runs to the next thing that gets it.
 * `at` is its place, and `at.of` tells which it is: if the same thing moves,
 * the line stays with it. `width` and `height` are those of the page.
 */
export function FocusLine({
  id,
  at,
  width,
  height,
  layer,
  reduced,
}: {
  id: string;
  at: Place & { of?: string | number };
  width: number;
  height: number;
  layer?: number;
  reduced: boolean;
}) {
  const paint = usePlotSkin()?.paint;
  const { x, y, of } = at;
  const right = x + (at.width ?? at.w ?? 0),
    bottom = y + (at.height ?? at.h ?? 0);
  const place = [x, y, right, bottom];
  const [run, setRun] = useState<{
    of: typeof of;
    place: number[];
    ahead: boolean[];
    jumps?: number;
  }>({ of, place, ahead: [] });
  if (run.of !== of || place.some((n, i) => n !== run.place[i]))
    setRun({
      of,
      place,
      // Its front goes ahead and its end follows.
      ahead: place.map((n, i) => (n - run.place[i]) * (i < 2 ? -1 : 1) > 0),
      jumps: run.of === of ? (run.jumps ?? 0) + 1 : run.jumps,
    });
  const edge = (i: number) => ({
    ...(run.ahead[i] ? springs.press : springs.turn),
    strike: run.jumps,
    at: place[i],
  });
  const lines = [
    useDriven({ reduced }, place[0], edge(0)),
    useDriven({ reduced }, place[1], edge(1)),
    useDriven({ reduced }, place[2], edge(2)),
    useDriven({ reduced }, place[3], edge(3)),
  ];
  return (
    <Entity id={id}>
      <Style layer={layer} />
      <Box width={width} height={height} />
      <Paint
        {...paint}
        light={lines.map((line) => line.value)}
        profile={[0, 1, kinds.line, 0]}
      />
      <Children>
        <Entity id={`${id}-way`}>
          {lines.map((line, i) => line.drive([[id, `around.${edges[i]}`]]))}
        </Entity>
      </Children>
    </Entity>
  );
}

/**
 * A light that runs once between a thing in the World and one in the Shell, see
 * web/lead.mjs. Without motion there is none: both ends show what it means.
 */
export function Lead({
  id,
  part,
  color,
  contract,
  reduced,
}: {
  id: string;
  part: LeadPart;
  color: readonly number[];
  contract: Contract;
  reduced: boolean;
}) {
  const paint = usePlotSkin()?.paint;
  const { length, seconds } = leadWay(part);
  const [red, green, blue] = color;
  if (reduced) return null;
  const whole = length + leadTail;
  return (
    <Entity id={id}>
      <Style {...{ red, green, blue }} layer={part.layer} />
      <Box width={part.w} height={part.h} />
      <Paint
        {...paint}
        light={[...part.from, ...part.to]}
        profile={[0, 1, kinds.lead, 0]}
      />
      <Children>
        <Entity id={`${id}-way`}>
          <Run
            id={`${id}-run`}
            contract={contract}
            targets={[id]}
            keys={{
              "head.x": [
                [0, 0],
                [(seconds * whole) / length, whole],
              ],
            }}
          />
        </Entity>
      </Children>
    </Entity>
  );
}
