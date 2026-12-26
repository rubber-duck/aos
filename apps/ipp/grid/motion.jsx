// The interface answers the hand. What is under the pointer lights up and
// rises a little, a press sinks and springs back, progress fills up, and
// whatever opens or closes slides and fades. IPP's clock runs all of it, so a
// busy actor cannot stall it. A clip makes later changes to its canvas slower,
// so each one goes as soon as it has nothing left to do.
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Animation,
  AnimationAsset,
  assetRef,
  Children,
  Entity,
  usePlotSkin,
} from "@ipp/react";
import { Box, Layout, Paint, Skin, Style } from "@ipp/react/gui";
import { glassColor } from "@ipp/react/gui-glass";
import { palette } from "../web/cyber-glass.mjs";
import { kinds } from "./cyber-paint.js";
import { FadeIn } from "./fade.jsx";
import { unfoldClip } from "./unfold.jsx";

const f32 = (value) => ({ kind: "f32", value });
const track = ({ id, fields }, name, keys, interpolation) => ({
  property: { component: id, offsets: [fields[name].offset] },
  keys: keys.map(([time, value]) => ({
    time,
    value: f32(value),
    ...(interpolation && { interpolation: { kind: interpolation } }),
  })),
});

// Touch. The time of this clip is how far a control is from rest: pressed
// down at 1, at rest at 2 and raised at 3, with room for a spring to overshoot.
const rest = 2,
  far = 4;
const levels = {
  rest: { target: rest, frequency: 3.6, damping: 0.75 },
  raised: { target: 3, frequency: 4.2, damping: 0.5 },
  pressed: { target: 1, frequency: 10, damping: 0.9 },
};
const travel = 1.8,
  glow = 0.65;
/** How long a control that was left takes to settle, in milliseconds. */
export const settleMs = 450;
// A quick click would be over before anyone sees it.
const pressMs = 90;

// The time of the other clip is the length of a progress bar, in units.
const longest = 4096;
const lengthSpring = { frequency: 1.5, damping: 1 };

export function MotionAssets({ contract }) {
  const { CanvasPaint, CanvasStyle, vec4 } = contract;
  const unfold = useMemo(() => unfoldClip(contract), [contract]);
  const [touch, length] = useMemo(() => {
    // The second value of a paint's profile.
    const light = (keys) => ({
      property: { component: CanvasPaint.id, name: "profile" },
      keys: keys.map(([time, value]) => ({
        time,
        value: { kind: "dynamic", value: vec4(0, value, 0, 0) },
      })),
    });
    return [
      {
        duration: far,
        tracks: [
          track(CanvasStyle, "y", [
            [0, travel * rest],
            [far, -travel * rest],
          ]),
          // The light is a value of the paint. IPP's springs cannot drive the
          // opacity of a part.
          light([
            [0, 1],
            [1, 1],
            [rest, 0],
            [3, glow],
            [far, 1],
          ]),
        ],
      },
      {
        duration: longest,
        tracks: [
          light([
            [0, 0],
            [longest, longest],
          ]),
        ],
      },
    ];
  }, [CanvasPaint, CanvasStyle, vec4]);
  return (
    <Entity id="motion">
      <AnimationAsset id="motion-touch" clip={touch} />
      <AnimationAsset id="motion-length" clip={length} />
      <AnimationAsset id="motion-unfold" clip={unfold} />
    </Entity>
  );
}

/**
 * Which controls of a canvas are being touched. `set` takes the rectangle
 * under the pointer, or nothing. The ones left behind stay until they rest.
 */
export function createTouch() {
  let entries = [],
    serial = 0,
    wanted = {},
    pressedAt = -Infinity,
    waiting;
  const listeners = new Set(),
    leaving = new Map();
  function publish(next) {
    entries = next;
    for (const listener of listeners) listener();
  }
  function leave(id) {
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
    const next = entries.map((entry) => {
      if (entry.key !== key) {
        leave(entry.id);
        return entry.level === "rest" ? entry : { ...entry, level: "rest" };
      }
      clearTimeout(leaving.get(entry.id));
      leaving.delete(entry.id);
      return { ...entry, level: pressed ? "pressed" : "raised" };
    });
    if (at && !entries.some((entry) => entry.key === key))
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
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(at, pressed = false) {
      const key = at && [at.action, at.x, at.y, at.width, at.height].join();
      if (key === wanted.key && pressed === wanted.pressed) return;
      wanted = { at, key, pressed };
      if (waiting) return;
      const left = pressed ? 0 : pressedAt + pressMs - performance.now();
      if (left > 0) waiting = setTimeout(apply, left);
      else apply();
    },
    /** Let go at once of what is no longer in `controls`. */
    keep(controls) {
      const here = (at) =>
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

// The parts that belong to a control: what it stands on, and what moves with
// it. A part wider or higher than the control is the ground around it.
const grounds = new Set(
  "key selected primary row current attention field openTab send knob".split(
    " ",
  ),
);
const slack = 6;
// A tip or a highlight can lie over a control. It only points at it.
const pointsAt = (group) => /^(tip|mark):/.test(group ?? "");
function under(at, parts) {
  const right = at.x + at.width,
    bottom = at.y + at.height;
  const moving = [];
  const inset = Math.min(4, at.height / 10);
  let ground,
    layer = Infinity,
    left = at.x + inset,
    end = right - inset;
  for (const part of parts) {
    if (pointsAt(part.group)) continue;
    const { x, y, finish } = part;
    const width = part.width ?? part.w ?? 0,
      height = part.height ?? part.h ?? part.size;
    if (
      x < at.x - slack ||
      y < at.y - slack ||
      x + width > right + slack ||
      y + height > bottom + slack ||
      height < 2
    )
      continue;
    moving.push(part);
    if (grounds.has(finish) && 2 * width > at.width && !ground) ground = part;
    layer = Math.min(layer, part.layer ?? 0);
    // Its light leaves room around all of it.
    const across = part.label ? 0.54 * part.size * part.label.length : width;
    left = Math.min(left, x - inset);
    end = Math.max(end, Math.min(right + slack, x + across + inset));
  }
  return {
    // A tall control only lights up. Moving all of it would be restless.
    moving: at.height > 120 ? [] : moving,
    plate: ground
      ? {
          x: ground.x,
          y: ground.y,
          width: ground.width ?? ground.w,
          height: ground.height ?? ground.h,
          layer: ground.layer ?? 0,
        }
      : {
          x: left,
          y: at.y + inset,
          width: end - left,
          height: at.height - 2 * inset,
          layer: layer < Infinity ? Math.max(1, layer - 1) : 1,
        },
  };
}

function TouchSpring({ level, plate, moving }) {
  const spring = useRef();
  const started = useRef(false);
  useEffect(() => {
    const { target, frequency, damping } = levels[level];
    void spring.current?.motion({
      mode: { kind: "spring", target, frequency, damping },
      min: 0,
      max: far,
      ...(!started.current && { position: rest }),
    });
    started.current = true;
  }, [level]);
  return (
    <Animation
      ref={spring}
      source={assetRef("motion-touch")}
      bindings={[
        ...[plate, ...moving].map((target) => ({ target, track: 0 })),
        { target: plate, track: 1 },
      ].map((binding) => ({
        ...binding,
        additive: true,
        referenceTime: rest,
      }))}
    />
  );
}

const [red, green, blue] = glassColor(palette.accent);
function Touch({ id, at, level, parts, extra, reduced, flow, entity }) {
  const { plate, moving } = useMemo(() => under(at, parts), [at, parts]);
  const { layer, x, y, width, height } = plate;
  const { paint } = usePlotSkin();
  // What opens on a press stays in its place, and only its light moves.
  const opens = flow?.folds.some((fold) => fold.id === at.action);
  const targets = opens ? extra : [...moving.map(entity), ...extra];
  const lit = reduced && level !== "rest" ? glow : 0;
  return (
    <>
      <Entity id={id}>
        <Style {...{ x, y, layer, red, green, blue }} />
        <Box width={width} height={height} />
        <Paint {...paint} profile={[0, lit, kinds.touch, 0]} />
      </Entity>
      {!reduced && (
        // The spring goes on from where it is when the parts change.
        <Entity id={id + "-spring"}>
          <TouchSpring level={level} plate={id} moving={targets} />
        </Entity>
      )}
    </>
  );
}
const none = () => [];
/** Draws what `touch` holds over `parts`, which carry their entity's `id`. */
export function Touches({ touch, extra = none, ...props }) {
  const entries = useSyncExternalStore(touch.subscribe, touch.get);
  return entries.map((entry) => (
    <Touch
      key={entry.id}
      {...entry}
      {...props}
      extra={extra(entry.at.action)}
    />
  ));
}

/**
 * The lit part of a progress bar. It grows to a new length tile by tile. Its
 * paint does that, because a spring on the layout draws the canvas anew.
 */
export function Fill({ id, width, height, reduced }) {
  const { paint } = usePlotSkin();
  const spring = useRef();
  useEffect(() => {
    void spring.current?.motion({
      mode: { kind: "spring", target: width, ...lengthSpring },
      min: 0,
      max: longest,
    });
  }, [width]);
  return (
    <>
      <Box width={width} height={height} />
      <Paint {...paint} profile={[0, reduced ? width : 0, kinds.fill, 0]} />
      {!reduced && (
        <Children>
          <Entity id={id + "-spring"}>
            <Animation
              ref={spring}
              source={assetRef("motion-length")}
              bindings={[
                { target: id, track: 0, additive: true, referenceTime: 0 },
              ]}
            />
          </Entity>
        </Children>
      )}
    </>
  );
}

const tail = 5;
/** A light that hops along the tiles of a progress bar while work goes on. */
export function Glint({ id, width, height, theme, contract, reduced }) {
  const pitch = Math.max(6, height + 2);
  const count = Math.ceil(width / pitch) + tail;
  const { CanvasStyle } = contract;
  const clip = useMemo(() => {
    const hop = Math.min(0.045, 1.3 / count);
    return {
      duration: count * hop + 0.7,
      tracks: [
        track(
          CanvasStyle,
          "x",
          Array.from({ length: count + 1 }, (_, i) => [i * hop, i * pitch]),
          "step",
        ),
      ],
    };
  }, [CanvasStyle, count, pitch]);
  if (reduced || width < pitch) return null;
  return (
    <Children>
      <Entity id={id + "-light"}>
        <Style x={-tail * pitch} />
        <Layout kind={0} width={tail * pitch} height={height} />
        <Skin theme={theme} />
      </Entity>
      <Entity key={count} id={id + "-clock"}>
        <AnimationAsset id={id + "-hop"} clip={clip} />
        <Animation
          source={assetRef(id + "-hop")}
          autoPlay
          looping
          bindings={[{ target: id + "-light", track: 0, additive: true }]}
        />
      </Entity>
    </Children>
  );
}

// How each kind of group comes and goes: seconds, and how far it slides.
const entrances = {
  menu: { seconds: 0.16, slide: -8 },
  dialog: { seconds: 0.2, slide: 14 },
  veil: { seconds: 0.2, slide: 0 },
  notice: { seconds: 0.22, slide: -12 },
  tip: { seconds: 0.12, slide: 5 },
  card: { seconds: 0.24, slide: 16 },
  mark: { seconds: 0.2, slide: 0 },
  // The next page of a window takes the place of the last one.
  page: { seconds: 0.22, slide: 10, replaces: true },
};

/**
 * Parts that share a `group` come and go together. Its name starts with its
 * kind, as in "menu:apps". `children` draws the parts of one group.
 */
export function Groups({ parts, contract, reduced, children }) {
  const groups = useMemo(
    () => Map.groupBy(parts, (part) => part.group ?? ""),
    [parts],
  );
  const [seen, setSeen] = useState(() => ({
    groups,
    // What was there from the start does not arrive.
    first: new Set(groups.keys()),
    leaving: new Map(),
  }));
  if (seen.groups !== groups) {
    const leaving = new Map(
      [...seen.leaving, ...seen.groups].filter(
        ([name]) =>
          name &&
          !groups.has(name) &&
          !reduced &&
          !entrances[name.split(":")[0]].replaces,
      ),
    );
    const first = new Set([...seen.first].filter((name) => groups.has(name)));
    setSeen({ groups, first, leaving });
  }
  const gone = (name) =>
    setSeen((now) => {
      const leaving = new Map(now.leaving);
      leaving.delete(name);
      return { ...now, leaving };
    });
  const draw = ([name, content], leaves) =>
    name ? (
      <FadeIn
        key={name}
        id={"group-" + name}
        {...entrances[name.split(":")[0]]}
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
