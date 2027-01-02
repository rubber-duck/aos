// The interface answers the hand. What is under the pointer rises a little and a
// press sinks, and whatever opens or closes does so from the control that asked
// for it. IPP's clock runs all of it, so a busy actor cannot stall it. A clip
// makes later changes to its canvas slower, so each one goes as soon as it has
// nothing left to do.
import { type ReactNode, useMemo, useState, useSyncExternalStore } from "react";
import { AnimationAsset, Entity } from "@ipp/react";
import { Layout, Style } from "@ipp/react/gui";
import { seconds, springs } from "../web/language.mjs";
import { groundOf, shows } from "./cyber-theme.ts";
import { DriveAssets, Spring } from "./drive.tsx";
import { FadeIn, type Opening } from "./fade.tsx";
import { Row, valuesOf } from "./ground.tsx";
import { widthOf } from "./letters.tsx";
import type { NamedPart, Span } from "./parts.ts";
import type { Contract } from "./types.ts";
import { unfoldClip } from "./unfold.tsx";

export function MotionAssets({ contract }: { contract: Contract }) {
  const unfold = useMemo(() => unfoldClip(contract), [contract]);
  return (
    <Entity id="motion">
      <DriveAssets on="flat" contract={contract} />
      <AnimationAsset id="motion-unfold" clip={unfold} />
    </Entity>
  );
}

/** A control with its place on the page. */
export type Touchable = {
  action: string;
  x: number;
  y: number;
  width: number;
  height: number;
};
type Level = "rest" | "raised" | "pressed";
/** A control that is being touched, or was a moment ago. */
type Entry = { id: string; key: string; at: Touchable; level: Level };
export type Touching = ReturnType<typeof createTouch>;
type Timer = ReturnType<typeof setTimeout>;

/** How long a control that was left takes to settle, in milliseconds. */
const settleMs = 450;
// A press stays down for at least this long, so that a quick click can be seen
// and a control whose result is on its way does not come up in between.
const pressMs = 1000 * seconds.turn;

/**
 * Which controls of a canvas are being touched. `set` takes the rectangle
 * under the pointer, or nothing. The ones left behind stay until they rest.
 */
export function createTouch() {
  let entries: Entry[] = [],
    serial = 0,
    wanted: { at?: Touchable; key?: string; pressed?: boolean } = {},
    pressedAt = -Infinity,
    waiting: Timer | undefined;
  const listeners = new Set<() => void>(),
    leaving = new Map<string, Timer>();
  function publish(next: Entry[]) {
    entries = next;
    for (const listener of listeners) listener();
  }
  function leave(id: string) {
    if (leaving.has(id)) return;
    leaving.set(
      id,
      setTimeout(() => {
        leaving.delete(id);
        publish(entries.filter((entry) => entry.id !== id));
      }, settleMs),
    );
  }
  function apply() {
    waiting = undefined;
    const { at, key, pressed } = wanted;
    if (pressed) pressedAt = performance.now();
    const next = entries.map((entry): Entry => {
      if (entry.key !== key) {
        leave(entry.id);
        return entry.level === "rest" ? entry : { ...entry, level: "rest" };
      }
      clearTimeout(leaving.get(entry.id));
      leaving.delete(entry.id);
      return { ...entry, level: pressed ? "pressed" : "raised" };
    });
    if (at && key && !entries.some((entry) => entry.key === key))
      next.push({
        id: "touch-" + ++serial,
        key,
        at,
        level: pressed ? "pressed" : "raised",
      });
    publish(next);
  }
  return {
    get: () => entries,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(at: Touchable | undefined, pressed = false) {
      const key = at && [at.action, at.x, at.y, at.width, at.height].join();
      if (key === wanted.key && pressed === wanted.pressed) return;
      wanted = { at, key, pressed };
      if (waiting) return;
      const left = pressed ? 0 : pressedAt + pressMs - performance.now();
      if (left > 0) waiting = setTimeout(apply, left);
      else apply();
    },
    /** Let go at once of what is no longer in `controls`. */
    keep(controls: readonly Touchable[]) {
      const here = (at: Touchable) =>
        controls.some(
          (c) =>
            c.action === at.action &&
            Math.abs(c.x - at.x) < 1 &&
            Math.abs(c.y - at.y) < 1,
        );
      if (wanted.at && !here(wanted.at)) wanted = {};
      if (entries.some((entry) => !here(entry.at)))
        publish(entries.filter((entry) => here(entry.at)));
    },
    close() {
      clearTimeout(waiting);
      for (const timer of leaving.values()) clearTimeout(timer);
      listeners.clear();
    },
  };
}

const slack = 6;
// A tip or a highlight can lie over a control. It only points at it.
const pointsAt = (group?: string) => /^(tip|mark):/.test(group ?? "");
/**
 * What the control `at` stands on: a part of its own, or else the place for one
 * under all that belongs to it. A part that is wider or higher than the control
 * is the ground around it, and a `handle` is what moves of a wider one.
 */
function under(at: Touchable, parts: NamedPart[]) {
  const right = at.x + at.width,
    bottom = at.y + at.height;
  const inset = Math.min(4, at.height / 10);
  let layer = Infinity,
    left = at.x + inset,
    end = right - inset;
  for (const part of parts) {
    if (pointsAt(part.group)) continue;
    const { x, y, label, size, face } = part;
    const width = part.width ?? part.w ?? 0,
      height = part.height ?? part.h ?? size;
    if (
      x < at.x - slack ||
      y < at.y - slack ||
      x + width > right + slack ||
      (height !== undefined && (y + height > bottom + slack || height < 2))
    )
      continue;
    if (groundOf(part) && (part.handle || 2 * width > at.width))
      return { ground: part };
    layer = Math.min(layer, part.layer ?? 0);
    // The ground leaves room around all of it.
    const across =
      label && size !== undefined ? widthOf(label, { size, face }) : width;
    left = Math.min(left, x - inset);
    end = Math.max(end, Math.min(right + slack, x + across + inset));
  }
  return {
    plate: {
      x: left,
      y: at.y + inset,
      width: end - left,
      height: at.height - 2 * inset,
      layer: layer < Infinity ? Math.max(1, layer - 1) : 2,
    },
  };
}

/** How far a hand moves a ground: from its place at rest up, or down. */
function reach(level: Level, ground: NamedPart | undefined) {
  if (level === "rest") return 0;
  // Until its result is there, or if it failed, it stays down.
  if (ground?.press && shows[ground.press].place > 0)
    return level === "raised" ? -0.15 : 0;
  return (level === "raised" ? shows.over : shows.pressed).place;
}

const hidden = valuesOf(groundOf({ finish: "touch" }));
/** What the touched controls are on. `entity` tells what shows a part now. */
type Page = {
  parts: NamedPart[];
  reduced: boolean;
  entity(part: NamedPart): string;
};
function Touch({
  id,
  at,
  level,
  parts,
  reduced,
  entity,
}: Omit<Entry, "key"> & Page) {
  const { ground, plate } = useMemo(() => under(at, parts), [at, parts]);
  const to = reach(level, ground);
  const target = ground ? entity(ground) : id;
  const [first] = useState(target);
  // Without motion it is there at once. So it is when the parts change and the
  // same control has another name.
  const strike = reduced ? to : target === first ? undefined : target;
  return (
    <>
      {plate && (
        <Entity id={id}>
          <Style x={plate.x} y={plate.y} layer={plate.layer} />
          <Layout kind={0} width={plate.width} height={plate.height} />
          <Row look="touch" values={hidden} />
        </Entity>
      )}
      <Entity id={id + "-hand"}>
        <Spring
          key={target}
          from={0}
          to={to}
          {...(level === "pressed" ? springs.press : springs.touch)}
          strike={strike}
          at={to}
          drives={[[target, "paint.w"]]}
        />
      </Entity>
    </>
  );
}
/** Draws what `touch` holds over `parts`, which carry their entity's `id`. */
export function Touches({ touch, ...props }: { touch: Touching } & Page) {
  const entries = useSyncExternalStore(touch.subscribe, touch.get);
  return entries.map(({ key, ...entry }) => (
    <Touch key={key} {...entry} {...props} />
  ));
}

// How long each kind of group takes to come, in seconds.
const entrances: { [kind: string]: number | undefined } = {
  menu: seconds.turn,
  side: seconds.turn,
  dialog: seconds.turn,
  veil: seconds.turn,
  notice: seconds.turn,
  tip: seconds.touch,
  card: seconds.turn,
  mark: seconds.turn,
  page: seconds.turn,
};
// The next page of a window takes the place of the last one at once.
const replaces = (name: string) => name.startsWith("page:");
const spanOf = ({
  y,
  h,
  height = h,
  size = 0,
}: Span): [top: number, bottom: number] => [y, y + (height ?? size)];
/**
 * How a group opens: from the edge that is next to what asked for it, which one
 * of its parts has as `from`. Without that it only fades in, in its place.
 */
function openingOf(parts: NamedPart[]): Opening | undefined {
  const from = parts.find((part) => part.from)?.from;
  if (!from) return;
  const spans = parts.map(spanOf);
  // With room for a front.
  const top = Math.min(...spans.map(([y]) => y)) - 8,
    bottom = Math.max(...spans.map(([, y]) => y)) + 12;
  const [start, end] = spanOf(from);
  return { top, bottom, down: start + end < top + bottom };
}

type Group = [name: string, parts: NamedPart[]];
/**
 * Parts that share a `group` come and go together. Its name starts with its
 * kind, as in "menu:apps". `children` draws the parts of one group.
 */
export function Groups({
  parts,
  contract,
  reduced,
  children,
}: {
  parts: NamedPart[];
  contract: Contract;
  reduced: boolean;
  children(parts: NamedPart[]): ReactNode;
}) {
  const groups = useMemo(
    () => Map.groupBy(parts, (part) => part.group ?? ""),
    [parts],
  );
  const [seen, setSeen] = useState(() => ({
    groups,
    // What was there from the start does not arrive.
    first: new Set(groups.keys()),
    leaving: new Map<string, NamedPart[]>(),
  }));
  if (seen.groups !== groups) {
    const leaving = new Map(
      [...seen.leaving, ...seen.groups].filter(
        ([name]) => name && !groups.has(name) && !reduced && !replaces(name),
      ),
    );
    const first = new Set([...seen.first].filter((name) => groups.has(name)));
    setSeen({ groups, first, leaving });
  }
  const gone = (name: string) =>
    setSeen((now) => {
      const leaving = new Map(now.leaving);
      leaving.delete(name);
      return { ...now, leaving };
    });
  const draw = ([name, content]: Group, leaves?: true) =>
    name ? (
      <FadeIn
        key={name}
        id={"group-" + name}
        seconds={entrances[name.split(":")[0]]}
        opening={openingOf(content)}
        contract={contract}
        reduced={reduced || seen.first.has(name)}
        leaves={leaves && (() => gone(name))}
      >
        {children(content)}
      </FadeIn>
    ) : (
      children(content)
    );
  return [
    ...[...groups].map((group) => draw(group)),
    ...[...seen.leaving]
      .filter(([name]) => !groups.has(name))
      .map((group) => draw(group, true)),
  ];
}
