// Something opens inside a page, such as the list of tool calls of a reply.
// The gap grows, what is in it comes into view, and everything below makes way,
// all on one curve. The page is authored as it ends up. Before it shows, a clip
// already holds it where the last one was, so there is no frame in between that
// shows neither or both. IPP's springs cannot drive a clip rectangle or a
// scale, so the clip has the curve of a spring as its keys.
import { useEffect, useRef, useState } from "react";
import { Animation, assetRef, Children, Entity } from "@ipp/react";
import { Style } from "@ipp/react/gui";

const frequency = 3.4;
/** How long it takes until nobody can see it move, in seconds. */
const settle = 0.5625;
const steps = 18;
// The clip waits this long for the page to show. It goes on without it.
const hold = 2;
/** How far there still is to go after `seconds`. It starts at 1. */
export function leftOf(seconds) {
  if (seconds >= settle) return 0;
  const t = 2 * Math.PI * frequency * Math.max(0, seconds);
  return (1 + t) * Math.exp(-t);
}
const curve = [
  [0, 1],
  ...Array.from({ length: steps + 1 }, (_, i) => {
    const seconds = (i * settle) / steps;
    return [hold + seconds, leftOf(seconds)];
  }),
];
// What comes into view also slides, by this much of its height.
const slide = 0.3;
const far = 1e5,
  slack = 0.5;

const nextOf = (fold) => fold.next ?? fold.y + fold.height;
const edgeOf = (fold) => fold.y + fold.height;
// Where a part is: over everything that moves, above the fold, in it or below.
const sideOf = (part, fold, top = -far) =>
  part.y < top - slack
    ? "over"
    : part.y < fold.y - slack
      ? "above"
      : part.y < edgeOf(fold) - slack
        ? "inside"
        : "below";
export function split(parts, fold, top) {
  const sides = { over: [], above: [], inside: [], below: [] };
  for (const part of parts) sides[sideOf(part, fold, top)].push(part);
  return sides;
}
const find = (flow, id) => flow?.folds.find((fold) => fold.id === id);
/** The entity that shows `part` in a layer. */
export function entityOf({ n, flow, fold: id }, part) {
  const fold = find(flow, id);
  return `flow-${n}/${fold ? sideOf(part, fold, flow.top) + "/" : ""}${part.id}`;
}

// One clip serves every opening, so that none has to wait for an upload. It
// takes each property a long way, up and down, and a target takes as much of it
// as it needs.
const reach = 8192;
const moving = ["clip_min_y", "clip_max_y", "y", "scale_y"];
export const unfoldClip = ({ CanvasStyle: { id, fields } }) => ({
  duration: hold + settle,
  tracks: moving.flatMap((name) =>
    [reach, -reach].map((far) => ({
      property: { component: id, offsets: [fields[name].offset] },
      keys: curve.map(([time, left]) => ({
        time,
        value: { kind: "f32", value: left * far },
      })),
    })),
  ),
});
/** Start `target` this far from where it ends up. */
export const binding = (target, name, start) => ({
  target,
  track: 2 * moving.indexOf(name) + (start < 0 ? 1 : 0),
  weight: Math.min(1, Math.abs(start) / reach),
  additive: true,
  referenceTime: hold + settle,
});

// How long a layer has been moving, in seconds. It stops when it is held.
const since = ({ held, start }, now) =>
  held ?? (start === undefined ? 0 : (now - start) / 1000);

/** The layer that takes over from `shown`, now that `fold` opened or closed. */
export function turn(shown, fold, parts, flow, n, now) {
  const before = find(shown.flow, fold.id);
  // It turned around on its way.
  const left =
    shown.fold === fold.id && shown.moving ? leftOf(since(shown, now)) : 0;
  const { edge = 0, shift = 0, lead = 0 } = left ? shown.from : {};
  return {
    n,
    parts,
    flow,
    fold: fold.id,
    from: {
      edge: edgeOf(before) + left * edge - edgeOf(fold),
      shift: nextOf(before) + left * shift - nextOf(fold),
      // At the end of a long page, what is above comes down when it closes.
      lead: before.y + left * lead - fold.y,
    },
    // What closes stays until the gap is gone.
    gone: fold.open
      ? []
      : [
          ...split(shown.parts, before, shown.flow.top).inside,
          ...(shown.gone ?? []),
        ],
    height: fold.open ? fold.height : before.height,
    moving: true,
  };
}

/**
 * The parts of a page that make way, as layers of which one shows. `flow` lists
 * the page's folds, and `page` tells one page from another.
 */
export function useUnfold(parts, flow, page, reduced) {
  const [state, setState] = useState(() => ({
    parts,
    page,
    layers: [{ n: 0, parts, flow, shown: true }],
  }));
  let now = state;
  if (state.parts !== parts || state.page !== page) {
    const { layers } = state;
    const top = layers.at(-1);
    const shown = layers.find((layer) => layer.shown);
    const turned =
      !reduced &&
      state.page === page &&
      flow?.folds.find((fold) => {
        const before = find(top.flow, fold.id);
        return before && before.open !== fold.open;
      });
    let next;
    if (state.page !== page)
      next = [{ n: top.n + 1, parts, flow, shown: true }];
    else if (!turned) next = layers.with(-1, { ...top, parts, flow });
    else {
      const from = find(shown.flow, turned.id);
      const now = performance.now();
      const done = since(shown, now);
      next =
        from && from.open !== turned.open
          ? [
              // It waits where it is, for the next one to go on from there.
              { ...shown, held: shown.moving ? done : undefined },
              turn(shown, turned, parts, flow, top.n + 1, now),
            ]
          : // It turned back before anyone saw it.
            [
              {
                ...shown,
                parts,
                flow,
                held: undefined,
                start: shown.start && now - 1000 * done,
              },
            ];
    }
    now = { parts, page, layers: next };
    setState(now);
  }
  const [change] = useState(() => ({
    show: (n) =>
      setState((state) => ({
        ...state,
        layers: state.layers.map((layer) =>
          layer.n === n
            ? { ...layer, shown: true }
            : { ...layer, shown: false },
        ),
      })),
    move: (n) =>
      setState((state) => ({
        ...state,
        layers: state.layers.map((layer) =>
          layer.n === n ? { ...layer, start: performance.now() } : layer,
        ),
      })),
    // The others are hidden by now, so nobody sees them go.
    rest: (n) =>
      setState((state) => ({
        ...state,
        layers: state.layers
          .filter((layer) => layer.n >= n)
          .map((layer) =>
            layer.n === n
              ? { ...layer, gone: [], moving: false, start: undefined }
              : layer,
          ),
      })),
  }));
  return { layers: now.layers, change };
}

function Opening({ id, layer, mark, change }) {
  const { n, shown, from, height, flow, fold } = layer;
  const held = layer.held !== undefined;
  const ref = useRef();
  const went = useRef(false);
  const { open } = find(flow, fold);
  const [bindings] = useState(() =>
    [
      [id + "/in", "clip_min_y", from.lead],
      [id + "/in", "clip_max_y", from.edge],
      [id + "/cut", "clip_min_y", from.edge],
      [id + "/below", "y", from.shift],
      [id + "/content", "y", from.lead + (open ? -slide : slide) * height],
      [id + "/above", "y", from.lead],
      // The arrow turns over.
      ...(mark
        ? [
            [mark.id, "scale_y", -2],
            [mark.id, "y", mark.height],
          ]
        : []),
    ]
      .filter(([, , start]) => start)
      .map((move) => binding(...move)),
  );
  useEffect(() => {
    // It opens at once if IPP does not answer.
    const late = setTimeout(change.show, 1000 * hold, n);
    return () => clearTimeout(late);
  }, [n, change]);
  useEffect(() => {
    if (!shown) return;
    const clock = ref.current;
    if (held) {
      void clock.pause();
      return () => void clock.play().catch(() => {});
    }
    if (!went.current) {
      const go = () => change.move(n);
      clock.seek(hold).then(go, go);
      went.current = true;
    }
    const late = setTimeout(change.rest, 1000 * (hold + 2 * settle), n);
    return () => clearTimeout(late);
  }, [shown, held, n, change]);
  return (
    <Entity id={id + "/motion"}>
      <Animation
        ref={ref}
        source={assetRef("motion-unfold")}
        autoPlay
        onPlaybackEvent={({ kind }) => {
          if (kind === "started") change.show(n);
          // Whatever went wrong, the page is authored as it ends up.
          else if (kind !== "paused") change.rest(n);
        }}
        bindings={bindings}
      />
    </Entity>
  );
}

function Layer({ layer, draw, change }) {
  const { n, parts, flow, shown, gone = [], moving, height } = layer;
  const id = "flow-" + n;
  const named = (part) => ({ ...part, id: entityOf(layer, part) });
  const fold = find(flow, layer.fold);
  let content = draw(parts.map(named));
  if (fold) {
    const { over, above, inside, below } = split(parts, fold, flow.top);
    const wide = { clipped: true, clip_min_x: -far, clip_max_x: far };
    const { top = -far, end = far } = flow;
    content = (
      <>
        {draw(over.map(named), "over")}
        <Entity id={id + "/head"}>
          <Style {...wide} clip_min_y={top} clip_max_y={end} />
          <Children>
            <Entity id={id + "/above"}>
              <Style y={0} />
              <Children>{draw(above.map(named))}</Children>
            </Entity>
            <Entity id={id + "/in"}>
              <Style
                {...wide}
                clip_min_y={fold.y - slack}
                clip_max_y={edgeOf(fold)}
              />
              <Children>
                <Entity id={id + "/content"}>
                  <Style y={fold.open ? 0 : -slide * height} />
                  <Children>
                    {draw(inside.map(named))}
                    {gone.length > 0 &&
                      draw(
                        gone.map((part, i) => ({
                          ...part,
                          id: `${id}/gone-${i}`,
                        })),
                        "gone",
                      )}
                  </Children>
                </Entity>
              </Children>
            </Entity>
            <Entity id={id + "/cut"}>
              <Style {...wide} clip_min_y={edgeOf(fold)} clip_max_y={end} />
              <Children>
                <Entity id={id + "/below"}>
                  <Style y={0} />
                  <Children>{draw(below.map(named))}</Children>
                </Entity>
              </Children>
            </Entity>
          </Children>
        </Entity>
      </>
    );
  }
  const mark = parts.find((part) => part.turns === layer.fold);
  return (
    <>
      <Entity id={id}>
        <Style alpha={shown ? 1 : 0} />
        <Children>{content}</Children>
      </Entity>
      {fold && moving && (
        <Opening
          {...{ id, layer, change }}
          mark={fold && mark && named(mark)}
        />
      )}
    </>
  );
}
/** Draws the layers of `useUnfold`. `draw` gets parts and returns entities. */
export function Unfold({ unfold: { layers, change }, ...props }) {
  return layers.map((layer) => (
    <Layer key={layer.n} {...{ layer, change }} {...props} />
  ));
}
