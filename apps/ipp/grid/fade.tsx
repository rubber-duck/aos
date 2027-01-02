// Whatever an application puts into its World arrives once, after its floor
// has built up. IPP's clock runs it. The clip first waits for the floor.
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  Animation,
  AnimationAsset,
  assetRef,
  Children,
  Entity,
  useWorld,
} from "@ipp/react";
import { Style } from "@ipp/react/gui";
import type { AnimationTrack, AnimationValue } from "@ipp/sdk";
import { clipSeconds, fadeSeconds, untilBuilt } from "./arrival.ts";
import type { Contract } from "./types.ts";

type Property = Extract<AnimationTrack["property"], { component: number }>;
/** Where a group opens: from its `top` down, or up from its `bottom`. */
export type Opening = { top: number; bottom: number; down: boolean };
/** The tracks that bring something in or take it away. */
type Kind = (
  contract: Contract,
  wait: number,
  seconds: number,
  opening?: Opening,
) => AnimationTrack[];
type Report = (kind: "started" | "completed" | "failed") => void;
type Timer = ReturnType<typeof setTimeout>;
/** What everything that arrives in the World of an application needs. */
export type Arrival = {
  contract: Contract;
  /** That of the application, whose floor may still have to be built. */
  world?: object;
  reduced: boolean;
};

const steps = 8;
const smooth = (t: number) => t * t * (3 - 2 * t);
/** Hold the first value for `wait` seconds, then ease to the last. */
function ease(
  wait: number,
  property: Property,
  value: (share: number) => AnimationValue,
  seconds = fadeSeconds,
): AnimationTrack {
  return {
    property,
    keys: [
      ...(wait > 0 ? [{ time: 0, value: value(0) }] : []),
      ...Array.from({ length: steps + 1 }, (_, i) => ({
        time: wait + (seconds * i) / steps,
        value: value(smooth(i / steps)),
      })),
    ],
  };
}
const field = <Fields extends { [name: string]: { offset: number } }>(
  { id, fields }: { id: number; fields: Fields },
  name: keyof Fields,
): Property => ({
  component: id,
  offsets: [fields[name].offset],
});
const f32 = (value: number) => ({ kind: "f32", value }) as const;

// What can arrive: a canvas, a part with the glass shader and any mesh. Each
// lists its animated fields.
// The canvas is authored opaque and its clip takes that away first, so that the
// clip adds nothing at the end and can go without a trace. It must go: while a
// canvas has a clip, every later change to its content is slower.
//
// With `opening` a part of the canvas also opens from its `top` down, or up from
// its `bottom`. What is on it stays in its place and comes into view.
const canvas: Kind = ({ CanvasStyle }, wait, seconds, opening) => [
  ease(wait, field(CanvasStyle, "opacity"), (value) => f32(value - 1), seconds),
  ...(opening
    ? [
        ease(
          wait,
          field(CanvasStyle, edgeOf(opening)),
          (value) => f32(closed(opening) * (1 - value)),
          seconds,
        ),
      ]
    : []),
];
const edgeOf = ({ down }: Opening) => (down ? "clip_max_y" : "clip_min_y");
const closed = ({ top, bottom, down }: Opening) =>
  down ? top - bottom : bottom - top;
// It goes back to where it came from, and faster.
const exit: Kind = ({ CanvasStyle }, wait, seconds, opening) => [
  ease(wait, field(CanvasStyle, "opacity"), (value) => f32(-value), seconds),
  ...(opening
    ? [
        ease(
          wait,
          field(CanvasStyle, edgeOf(opening)),
          (value) => f32(closed(opening) * value),
          seconds,
        ),
      ]
    : []),
];
const wide = { clip_min_x: -1e5, clip_max_x: 1e5 };
const glass: Kind = ({ CustomMaterial, f32 }, wait) => [
  ease(wait, { component: CustomMaterial.id, name: "appear" }, (value) => ({
    kind: "dynamic",
    value: f32(value),
  })),
];
// A mesh waits flat and far below, where no camera sees it. These numbers and
// the way back to 0 and 1 are exact.
const hidden = { y: -1024, sy: 1 / 1024 };
const shown = { y: 0, sy: 1 };
const mesh: Kind = ({ Transform }, wait) => [
  ease(wait, field(Transform, "sy"), (value) => f32(value * (1 - hidden.sy))),
  {
    property: field(Transform, "y"),
    keys: [
      { time: 0, value: f32(0), interpolation: { kind: "step" } },
      { time: wait + 0.001, value: f32(-hidden.y) },
    ],
  },
];

type Arriving = Arrival & {
  id: string;
  kind: Kind;
  targets: string[];
  /** A pause in seconds before it starts. */
  after?: number;
  seconds?: number;
  opening?: Opening;
  toEnd?: boolean;
  hold?: number;
};
/**
 * Bring the entities `targets` in. A clip adds its change to what their caller
 * authored and holds it: the change since its start, or `toEnd` the change
 * that is left until its end. `report` gets "started", "completed" or, also if
 * IPP has not started the clip long after it should have, "failed". A clip that
 * is over changes nothing any more. With `hold` it stays at its end for that
 * many seconds, which leaves time to remove what it hid.
 */
function Arrive({
  id,
  contract,
  world,
  kind,
  targets,
  after = 0,
  ...rest
}: Arriving & { report: Report }) {
  const { toEnd, report, seconds = fadeSeconds, hold = 0 } = rest;
  // Its content can change while it opens, but not the way it goes.
  const [opening] = useState(rest.opening);
  const [wait] = useState(() =>
    Math.max(0, (world ? untilBuilt(world) : 0) + after),
  );
  const late = useRef<Timer>(undefined);
  const source = useMemo(
    () => ({
      duration: clipSeconds(wait + seconds + hold),
      tracks: kind(contract, wait, seconds, opening),
    }),
    [contract, kind, wait, seconds, opening, hold],
  );
  useEffect(() => {
    const limit = 1000 * (wait + seconds) + 2000;
    late.current = setTimeout(report, limit, "failed");
    return () => clearTimeout(late.current);
  }, [report, wait, seconds]);
  return (
    <>
      <AnimationAsset id={id} clip={source} />
      <Animation
        source={assetRef(id)}
        autoPlay
        bindings={targets.flatMap((target) =>
          source.tracks.map((_, track) => ({
            target,
            track,
            ...(toEnd && { additive: true, referenceTime: source.duration }),
          })),
        )}
        onPlaybackEvent={({ kind }) => {
          if (kind === "started") {
            clearTimeout(late.current);
            const end = 1000 * (wait + seconds) + 30;
            if (hold) late.current = setTimeout(report, end, "completed");
          }
          if (kind === "started" || kind === "completed") report(kind);
          else if (kind === "failed" || kind === "invalidated")
            report("failed");
        }}
      />
    </>
  );
}

/** What to author, and the animation that takes it from `start` to `done`. */
function useArrival<Authored>(
  start: Authored,
  done: Authored,
  props: Arriving,
): [Authored, ReactNode?] {
  const [state, report] = useState<Parameters<Report>[0]>();
  if (props.reduced || state === "failed") return [done];
  return [start, <Arrive key="arrival" {...props} report={report} />];
}

/**
 * Everything in a canvas fades in. `world` is the application's World that the
 * canvas belongs to, `after` a pause in seconds before it starts. It can also
 * take its own `seconds` and have an `opening`. With `leaves` it fades out again
 * and calls that at the end.
 */
export function FadeIn({
  id = "arrival",
  leaves,
  children,
  ...props
}: Arrival & {
  id?: string;
  after?: number;
  seconds?: number;
  opening?: Opening;
  leaves?(): void;
  children: ReactNode;
}) {
  const { opening } = props;
  const [state, report] = useState<Parameters<Report>[0] | undefined>(
    props.reduced ? "completed" : undefined,
  );
  const arrived = state === "completed" || state === "failed";
  // Removing a clip takes its change away, which can show before the parts are
  // gone. So they first turn transparent by themselves.
  const [left, setLeft] = useState(false);
  // It was called back while it was leaving.
  if (left && !leaves) setLeft(false);
  const [leave] = useState(
    (): Report => (kind) => {
      if (kind !== "started") setLeft(true);
    },
  );
  const gone = useRef(leaves);
  gone.current = leaves;
  const world = useWorld();
  useEffect(() => {
    if (!left) return;
    // Changes that wait are sent as one. IPP must have this one before the
    // parts and their clip go, or they flash up once more.
    let stop: (() => void) | undefined;
    const go = () => {
      if (world.getCommitStatus().status === "pending") return;
      stop?.();
      gone.current?.();
    };
    const timer = setTimeout(() => {
      stop = world.subscribeCommits(go);
      go();
    }, 150);
    return () => {
      clearTimeout(timer);
      stop?.();
    };
  }, [left, world]);
  return (
    <>
      <Entity id={id}>
        {/* Its alpha hides the canvas until the clip does. */}
        <Style
          opacity={1}
          alpha={state && !left ? 1 : 0}
          {...(opening && {
            ...wide,
            clipped: !!leaves || !arrived,
            clip_min_y: opening.top,
            clip_max_y: opening.bottom,
          })}
        />
        <Children>{children}</Children>
      </Entity>
      {leaves && (
        <Entity key="exit" id={id + "-leaving"}>
          <Arrive
            {...props}
            id={id + "-exit"}
            seconds={0.7 * (props.seconds ?? fadeSeconds)}
            hold={30}
            kind={exit}
            targets={[id]}
            report={leave}
          />
        </Entity>
      )}
      {!arrived && !leaves && (
        <Entity key="arrival" id={id + "-arriving"}>
          <Arrive
            {...props}
            id={id + "-clip"}
            kind={canvas}
            targets={[id]}
            toEnd
            report={report}
          />
        </Entity>
      )}
    </>
  );
}

type Together<Authored> = Arrival & {
  id: string;
  targets: string[];
  children(authored: Authored): ReactNode;
};
/**
 * Parts with the glass shader fade in together. `children` gets the `appear`
 * to author. `targets` may lose entities later but never gain any.
 */
export function FadeParts({ children, ...props }: Together<number>) {
  const [appear, arrival] = useArrival(0, 1, {
    ...props,
    id: props.id + "-arrival",
    kind: glass,
  });
  return (
    <>
      {children(appear)}
      {props.targets.length > 0 && arrival}
    </>
  );
}

/**
 * Meshes with materials of their own, which nothing here can fade, grow up
 * from the floor together instead. `children` gets the Transform to author.
 */
export function GrowMeshes({
  children,
  ...props
}: Together<{ y: number; sy: number }>) {
  const [place, arrival] = useArrival(hidden, shown, {
    ...props,
    id: props.id + "arrival",
    kind: mesh,
  });
  return (
    <>
      {children(place)}
      {props.targets.length > 0 && arrival}
    </>
  );
}
