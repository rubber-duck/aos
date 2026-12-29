// What a control stands on where it is only a rectangle, in a window, in Chat,
// on a Stage and in the Shell, and the cells of progress. The theme says how
// they look. Here they move from one state to the next on IPP's clock, which
// only changes values of their paint: nothing here leaves its place.
import { useEffect, useState } from "react";
import { Children, Entity, usePlotSkin } from "@ipp/react";
import { Box, Layout, Paint, Skin, Style } from "@ipp/react/gui";
import { useGuiKit } from "@ipp/react/gui-kit";
import { springs, strength } from "../web/language.mjs";
import { cellFlags, kinds } from "./cyber-paint.js";
import { groundOf } from "./cyber-theme.js";
import { Spring, useDriven } from "./drive.jsx";

/**
 * A part with the light of the theme `look` and paint `values` of its own. IPP
 * adds to these what the springs of a part contribute, and loses that when the
 * row is written again. So a part keeps the values that it started with.
 */
export function Row({ look, values }) {
  const kit = useGuiKit();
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
export const valuesOf = ({ kind, front, light, place }) => [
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
export function Value({ id, path, from, to, spring, strike, at, reduced }) {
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
function useChanges(key, other) {
  const [seen, setSeen] = useState({ key, other });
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
export function Ground({ id, part, width, height, reduced }) {
  const { finish, press, x, y } = part;
  const now = groundOf(part);
  const [first] = useState(now);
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
            spring={springs.cool}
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
export function Cells({ id, part, width, height, reduced }) {
  const { done = 0, total = 0 } = part;
  const flags = Object.entries(cellFlags).reduce(
    (sum, [name, flag]) => sum + (part[name] ? flag : 0),
    0,
  );
  const [first] = useState([done, total, flags]);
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

const edges = "xyzw";
/**
 * The line around what has the focus. It runs to the next thing that gets it.
 * `at` is its place, and `at.of` tells which it is: if the same thing moves,
 * the line stays with it. `width` and `height` are those of the page.
 */
export function FocusLine({ id, at, width, height, layer, reduced }) {
  const { paint } = usePlotSkin();
  const { x, y, of } = at;
  const place = [x, y, x + (at.width ?? at.w), y + (at.height ?? at.h)];
  const [run, setRun] = useState({ of, place, ahead: [] });
  if (run.of !== of || place.some((n, i) => n !== run.place[i]))
    setRun({
      of,
      place,
      // Its front goes ahead and its end follows.
      ahead: place.map((n, i) => (n - run.place[i]) * (i < 2 ? -1 : 1) > 0),
      jumps: run.of === of ? (run.jumps ?? 0) + 1 : run.jumps,
    });
  const edge = (i) => ({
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
