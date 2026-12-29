// What a panel of the Shell is made of: boxes, text, icons and the few ways in
// which they move. Every size is in pixels of the panel.

import {
  Animation,
  AnimationAsset,
  assetRef,
  Children,
  Entity,
  PresentationGate,
  Resources,
  useEntityId,
} from "@ipp/react";
import { Behavior, Layout, Skin, Style, Text } from "@ipp/react/gui";
import { glassColor } from "@ipp/react/gui-glass";
import { useGuiKit } from "@ipp/react/gui-kit";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { plates } from "../web/cyber-glass.mjs";
import { seconds, springs } from "../web/language.mjs";
import { Icon, palette } from "./cyber-glass.jsx";
import { DriveAssets, useMoved } from "./drive.jsx";
import { Cells, Ground } from "./ground.jsx";
import { markOf } from "./marks.js";

export const [ROW, COLUMN, STACK] = [1, 2, 3];
export const small = 14,
  body = 16;
// The face has one weight, and all of its glyphs are this wide.
export const advance = 0.54;
const natural = 1.15;
const colors = {
  ...palette,
  header: "#0f222b",
  bar: "#0c1d26",
  list: "#07131b",
  panel: plates.panel[0],
  edge: plates.panel[1],
  field: plates.field[0],
};
const linear = Object.fromEntries(
  Object.entries(colors).map(([name, value]) => [name, glassColor(value)]),
);
/** What a word of the desk is about: its mark, and the tone of its text. */
export const states = {
  approved: { mark: "done", tone: "text" },
  pending: { mark: "attention", tone: "amber" },
  denied: { mark: "error", tone: "error" },
  // It is over, so it has no light.
  revoked: { tone: "neutral" },
};

export const PanelContext = createContext();
export const usePanel = () => useContext(PanelContext);
export const widthOf = (text, size) => text.length * size * advance;

/** Lines of at most `width`. What has no space to break at breaks anywhere. */
export function wrap(value, size, width) {
  const columns = Math.max(1, Math.floor(width / (size * advance) + 1e-6));
  const lines = [];
  for (const paragraph of String(value).split("\n")) {
    let line = "";
    for (let word of paragraph.split(" ")) {
      if (line && line.length + 1 + word.length <= columns) {
        line += " " + word;
        continue;
      }
      // A long word starts on a line of its own.
      if (line) lines.push(line);
      while (word.length > columns) {
        lines.push(word.slice(0, columns));
        word = word.slice(columns);
      }
      line = word;
    }
    lines.push(line);
  }
  return lines;
}

/** A box that lays out what is in it. `fill` and `edge` name its colors. */
export function Box({
  id: given,
  kind = COLUMN,
  fill,
  edge,
  alpha = 1,
  style,
  children,
  extra,
  ...layout
}) {
  const id = useEntityId(given);
  return (
    <Entity id={id}>
      <PresentationGate open />
      {style && <Style {...style} />}
      <Layout
        kind={kind}
        fit_width={layout.width === undefined && !layout.flex}
        fit_height={layout.height === undefined && !layout.flex}
        {...layout}
      />
      {(fill || edge) && <Paint {...{ fill, edge, alpha }} />}
      {extra}
      <Children>{children}</Children>
    </Entity>
  );
}
function Paint({ fill, edge, alpha }) {
  const kit = useGuiKit();
  const parts = useMemo(() => {
    const { contract } = kit;
    const part = contract.guiPaintPartIndex({ part: "background" });
    const row = {
      part,
      color: fill ? [...linear[fill].slice(0, 3), alpha] : [0, 0, 0, 0],
      ...(edge && { border_width: 1, border_color: linear[edge] }),
    };
    return contract.GuiSkin.encodeParts({
      nextSlot: 1,
      rows: new Map([[0, row]]),
    });
  }, [kit, fill, edge, alpha]);
  return <Skin theme={kit.theme("plain")} parts={parts} />;
}
export const Rule = () => <Box fill="line" height={1} fit_width={false} />;
/** Takes the room that is left in a row, or in a column. */
export const Push = ({ down }) => (
  <Box flex={1} {...(down ? { width: 0 } : { height: 0 })} />
);

/** One line of text. Bold is a second strike a little to the right. */
export function Line({
  text,
  size = body,
  tone = "text",
  bold,
  lead = 1.5,
  under,
  ...layout
}) {
  const id = useEntityId();
  const { font } = usePanel();
  const [red, green, blue] = linear[tone];
  const height = size * lead;
  const strike = (name, x) => (
    <Entity key={name} id={`${id}/${name}`}>
      <PresentationGate open />
      <Style x={x} />
      <Layout
        kind={0}
        padding_top={(height - size * natural) / 2}
        height={height}
      />
      <Text source={font} text={text} font_size={size} />
    </Entity>
  );
  return (
    <Entity id={id}>
      <PresentationGate open />
      <Style {...{ red, green, blue }} />
      <Layout kind={STACK} fit_width height={height} {...layout} />
      <Children>
        {strike("line", 0)}
        {bold && strike("weight", size * 0.055)}
        {under !== undefined && (
          <Box
            fill="text"
            width={size * advance}
            height={1.5}
            margin_left={under * size * advance}
            margin_top={height * 0.5 + size * 0.47}
          />
        )}
      </Children>
    </Entity>
  );
}
/** Text over as many lines as it takes. `after` follows the last word. */
export function Words({ text, width, after, ...line }) {
  const { size = body } = line;
  const lines = wrap(text, size, width);
  const last = lines.length - 1;
  const fits =
    after && widthOf(lines[last], size) + 10 + tagWidth(after) <= width;
  return (
    <Box>
      {lines.map((value, i) =>
        fits && i === last ? (
          <Box key={i} kind={ROW} gap={10} align_items={0}>
            <Line text={value} {...line} />
            <Tag text={after} />
          </Box>
        ) : (
          <Line key={i} text={value} {...line} />
        ),
      )}
      {after && !fits && <Tag text={after} />}
    </Box>
  );
}
const tagSize = 13;
export const tagWidth = (text) => Math.ceil(widthOf(text, tagSize)) + 17;
export const Tag = ({ text }) => (
  <Box kind={ROW} edge="line" padding_left={7} padding_right={7}>
    <Line text={text} size={tagSize} tone="neutral" />
  </Box>
);
/** A number. With a `badge` that many wait for the user. */
export const Count = ({ value, badge }) => (
  <Line
    text={String(value)}
    size={small}
    tone={badge ? "amber" : "neutral"}
    bold={badge}
    align_y={0}
  />
);
const mark = { width: 20, height: 8 };
/** The shape that a floor shows for the same `state`. */
export function Mark({ state }) {
  const id = useEntityId();
  const { reduced } = usePanel();
  const { width, ...part } = markOf({ x: 0, y: 0, state, ...mark });
  const Shape = part.finish === "cells" ? Cells : Ground;
  return (
    <Box {...mark} align_y={0} padding_left={part.x}>
      <Entity key={state} id={id}>
        <PresentationGate open />
        <Shape {...{ id, part, width, reduced }} height={mark.height} />
      </Entity>
    </Box>
  );
}

/** An icon. With `open` it points to where a fold opens, and up once it has. */
export function Glyph({ name, size = 20, tone = "text", open, ...layout }) {
  const id = useEntityId();
  const { start, at, moves } = useEnds(open ? 1 : 0);
  const { icons } = usePanel();
  const [red, green, blue] = linear[tone];
  return (
    <Entity id={id}>
      <PresentationGate open />
      <Style
        {...{ red, green, blue }}
        scale_y={at ? -1 : 1}
        pivot_x={0.5}
        pivot_y={0.5}
      />
      <Layout kind={0} width={size} height={size} align_y={0} {...layout} />
      <Icon id={id} icons={icons} name={`${name}Icon`} size={size} />
      {open !== undefined && moves && (
        <Way
          target={id}
          clip="flip"
          start={start}
          to={open ? 1 : 0}
          run={swing}
        />
      )}
    </Entity>
  );
}

// What moves here: a fold opens below its title, its arrow flips, and new content
// fades in where it stays.
export function Motions({ contract }) {
  const clips = useMemo(() => {
    const { GuiLayout, CanvasStyle } = contract;
    const track = ({ id, fields }, name, keys) => ({
      property: { component: id, offsets: [fields[name].offset] },
      keys: keys.map(([time, value]) => ({
        time,
        value: { kind: "f32", value },
      })),
    });
    const way = (component, name, value) => ({
      duration: 1,
      tracks: [
        track(component, name, [
          [0, 0],
          [1, value],
        ]),
      ],
    });
    // Fast at first, then easing into its place.
    const flip = (value) => ({
      duration: seconds.turn,
      tracks: [
        track(
          CanvasStyle,
          "scale_y",
          [0, 0.44, 0.75, 0.94, 1].map((part, i, { length }) => [
            (seconds.turn * i) / (length - 1),
            part * value,
          ]),
        ),
      ],
    });
    return {
      "open-on": way(GuiLayout, "height_fraction", 1),
      "open-back": way(GuiLayout, "height_fraction", -1),
      "flip-on": flip(-2),
      "flip-back": flip(2),
      appear: {
        duration: 0.18,
        tracks: [
          track(CanvasStyle, "opacity", [
            [0, -1],
            [0.18, 0],
          ]),
        ],
      },
      // A message that everything went well leaves by itself.
      visit: {
        duration: 6.6,
        tracks: [
          track(CanvasStyle, "opacity", [
            [0, -1],
            [0.22, 0],
            [6.2, 0],
            [6.6, -1],
          ]),
        ],
      },
    };
  }, [contract]);
  return (
    <Entity id="access-motion">
      <DriveAssets on="flat" contract={contract} />
      {Object.entries(clips).map(([name, clip]) => (
        <AnimationAsset key={name} id={`access-${name}`} clip={clip} />
      ))}
    </Entity>
  );
}
const spring = (animation, away) =>
  animation.motion({
    mode: { kind: "spring", target: away ? 1 : 0, ...springs.turn },
    min: 0,
    max: 1,
  });
// IPP has no springs for a scale, so this one plays its clip back and forth.
const swing = (animation, away) => animation.playAtSpeed(away ? 1 : -1);
/**
 * Moves a field of `target` between its two ends, 0 and 1. The target keeps the
 * end where it started, and the clip adds the way to the other one.
 */
function Way({ target, clip, start, to, run }) {
  const { ref, lost, move } = useMoved();
  const now = useRef(start);
  useEffect(() => {
    if (now.current === to && !lost) return;
    now.current = to;
    move((way) => run(way, to !== start));
  }, [to, start, run, lost]);
  return (
    <Resources>
      <Entity bindTo={target}>
        <Animation
          key={lost}
          ref={ref}
          source={assetRef(`access-${clip}-${start ? "back" : "on"}`)}
          autoPlay={false}
        />
      </Entity>
    </Resources>
  );
}
/** Which end to author, and whether something has to move. */
function useEnds(to) {
  const { reduced } = usePanel();
  const [start] = useState(to);
  return { start, at: reduced ? to : start, moves: !reduced };
}
/** Plays once when it is there for the first time. */
export function Enter({ clip, children, ...box }) {
  const id = useEntityId();
  const { reduced } = usePanel();
  return (
    <Box
      id={id}
      style={{ opacity: 1 }}
      {...box}
      extra={
        !reduced && (
          <Resources>
            <Entity bindTo={id}>
              <Animation source={assetRef(`access-${clip}`)} autoPlay />
            </Entity>
          </Resources>
        )
      }
    >
      {children}
    </Box>
  );
}
/** Shows as much of its content as it is open. */
export function Region({ open, children }) {
  const id = useEntityId();
  const to = open ? 1 : 0;
  const { start, at, moves } = useEnds(to);
  return (
    <Entity id={id}>
      <PresentationGate open />
      <Layout kind={COLUMN} clip fit_height height_fraction={at} />
      <Behavior enabled={open} focusable={false} semantic_label="" />
      <Children>{children}</Children>
      {moves && (
        <Way target={id} clip="open" start={start} to={to} run={spring} />
      )}
    </Entity>
  );
}
