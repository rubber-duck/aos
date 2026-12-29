// What moves in the World is a number of a part, and IPP's clock moves it. So a
// busy actor cannot stall anything. A `Spring` follows a value that may change
// at any moment, and a `Run` plays given keys once or in a loop. Both add to
// what the part is authored with. A number is named "run.x" for one component
// of a parameter, "raise" for a whole one and "Transform.y" for a place. Flat
// parts have "paint.w" for a value of their paint, see cyber-paint.js, and
// "around.x" for an edge of the line around what has the focus.
import { useEffect, useMemo, useRef, useState } from "react";
import { Animation, AnimationAsset, assetRef, useWorld } from "@ipp/react";
import { clipSeconds } from "./arrival.js";
import { typeOf } from "./materials.js";

const index = { x: 0, y: 1, z: 2, w: 3 };
/** The property and the values of a number, in IPP's terms. */
function property(contract, path) {
  const { CustomMaterial } = contract;
  const [name, part] = path.split(".");
  if (name === "Transform" || name === "CanvasStyle")
    return {
      property: {
        component: contract[name].id,
        offsets: [contract[name].fields[part].offset],
      },
      value: (n) => ({ kind: "f32", value: n }),
    };
  const { GuiSkin, CanvasPaint } = contract;
  const [at, type] =
    name === "paint"
      ? [
          {
            component: GuiSkin.id,
            offsets: [GuiSkin.partsOffset(0, "paint_data")],
          },
          "vec4",
        ]
      : name === "around"
        ? [{ component: CanvasPaint.id, name: "light" }, "vec4"]
        : [{ component: CustomMaterial.id, name }, typeOf(name)];
  const size = { vec2: 2, vec3: 3, vec4: 4 }[type];
  return {
    property: at,
    value: (n) => ({
      kind: "dynamic",
      value: size
        ? contract[type](
            ...Array.from({ length: size }, (_, i) =>
              i === index[part] ? n : 0,
            ),
          )
        : contract.f32(n),
    }),
  };
}

// The sample time of these clips is the value itself, from -range to range, so a
// spring keeps its speed when the value changes. "-carry.x" goes the other way.
const vec = (name, parts) => Array.from(parts, (part) => `${name}.${part}`);
const worldClips = {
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
      ...vec("voicePlace", "xyzw"),
      ...vec("voiceTurn", "xyzw"),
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
    ],
  },
  // Ways are longer than anything else that moves.
  "grid-way": { range: 1024, tracks: vec("run", "xy") },
  // Steps are counted, and nobody knows how many there will be. The others are
  // sets of columns, see waiting.js.
  "grid-count": {
    range: 65536,
    tracks: [...vec("work", "xyw"), ...vec("waitFlag", "yz")],
  },
};
// What is written on a block, in the units of its canvas.
const labelClips = {
  "canvas-drive": { range: 4096, tracks: ["CanvasStyle.y"] },
};
const flatClips = {
  // The light and the place of a control, and how new its last step is.
  "flat-drive": { range: 8, tracks: ["paint.w"] },
  "flat-count": {
    range: 65536,
    tracks: ["paint.y", "paint.z", ...vec("around", "xyzw")],
  },
};
const trackOf = new Map(
  Object.entries({ ...worldClips, ...labelClips, ...flatClips }).flatMap(
    ([source, { range, tracks }]) =>
      tracks.map((path, track) => [path, { source, range, track }]),
  ),
);

const clipsOf = { world: worldClips, labels: labelClips, flat: flatClips };
/**
 * The clips that springs need: those of a World, or of a canvas with the
 * `labels` of blocks or with `flat` panels and controls.
 */
export function DriveAssets({ contract, on = "world" }) {
  const made = useMemo(
    () =>
      Object.entries(clipsOf[on]).map(([id, { range, tracks }]) => [
        id,
        {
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
      ]),
    [contract, on],
  );
  return made.map(([id, clip]) => (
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
  const ref = useRef();
  const [lost, lose] = useState(0);
  const move = (control) =>
    void control(ref.current).catch(() =>
      lose((n) => (n === lost ? n + 1 : n)),
    );
  return { ref, lost, move };
}

/**
 * Adds how far `to` is from `from`, the value the targets are authored with, to
 * the numbers of the `drives`: a list of [target, path]. Whenever `strike`
 * changes it starts anew from the value `at` or gets a push of `speed`. With a
 * `pace` it is no spring, but goes there with that many per second and stops.
 */
export function Spring({
  to,
  from = to,
  frequency,
  damping,
  drives,
  strike,
  at,
  speed,
  pace,
  jumps = false,
}) {
  const { ref, lost, move } = useMoved();
  const [start] = useState(from);
  const state = useRef({ moved: false, lost });
  const { source, range } = trackOf.get(drives[0][1]);
  useEffect(() => {
    const { moved, strike: last } = state.current;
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
    const up = to >= (position ?? state.current.to);
    state.current = { moved: true, strike, to, lost };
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
          min: up ? 0 : to + range,
          max: up ? to + range : 2 * range,
          ...(position !== undefined && { position: position + range }),
          velocity: up ? pace : -pace,
        }),
      );
    move((spring) =>
      spring.motion({
        mode: { kind: "spring", target: to + range, frequency, damping },
        min: 0,
        max: 2 * range,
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
        track: trackOf.get(path).track,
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
export function useDriven({ reduced }, to, { from = to, ...spring }) {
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
export const useHeld = (services, to, from = to) =>
  useDriven(services, to, { from, jumps: true });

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
}) {
  const world = useWorld();
  const [clip] = useState(() => {
    const paths = Object.entries(keys);
    const end = Math.max(...paths.map(([, list]) => list.at(-1)[0]));
    return {
      duration: clipSeconds(delay + end),
      tracks: paths.map(([path, list]) => {
        const { property: at, value } = property(contract, path);
        const wait = delay ? [[-delay, list[0][1]]] : [];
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
  const latest = useRef();
  latest.current = { onEnd, onOver };
  // The clock of this actor only cleans up after what is over. A clip starts
  // when IPP has loaded it.
  const [started, start] = useState(false);
  useEffect(() => {
    if (looping) return;
    let timer, stop;
    const over = () => {
      if (world.getCommitStatus().status === "pending") return;
      stop();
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
