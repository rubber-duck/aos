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
import { Icon, palette } from "./cyber-glass.jsx";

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
  panel: "#08161f",
  edge: "#3f767d",
  note: "#2a2620",
  field: "#07161c",
  good: "#0b2a2a",
  bad: "#3c3039",
};
const linear = Object.fromEntries(
  Object.entries(colors).map(([name, value]) => [name, glassColor(value)]),
);
export const tones = {
  approved: "online",
  pending: "amber",
  denied: "error",
  revoked: "error",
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
        {/* Dark letters on a bright ground look thinner than they are. */}
        {bold && tone === "page" && strike("more", size * 0.028)}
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
export const Count = ({ value, badge }) =>
  badge ? (
    <Box
      kind={ROW}
      fill="amber"
      padding_left={5}
      padding_right={5}
      align_y={0}
      align_items={0}
    >
      <Line text={String(value)} size={small} tone="page" bold lead={1.3} />
    </Box>
  ) : (
    <Line text={String(value)} size={small} tone="neutral" align_y={0} />
  );

export function Glyph({ name, size = 20, tone = "text", turn, ...layout }) {
  const id = useEntityId();
  const { start, at, moves } = useEnds(turn ?? 0);
  const { icons } = usePanel();
  const [red, green, blue] = linear[tone];
  return (
    <Entity id={id}>
      <PresentationGate open />
      <Style
        {...{ red, green, blue }}
        rotation={at * quarter}
        pivot_x={0.5}
        pivot_y={0.5}
      />
      <Layout kind={0} width={size} height={size} align_y={0} {...layout} />
      <Icon id={id} icons={icons} name={`${name}Icon`} size={size} />
      {turn !== undefined && moves && (
        <Way target={id} clip="turn" start={start} to={turn} run={swing} />
      )}
    </Entity>
  );
}

const quarter = Math.PI / 2;
// What moves here: a fold opens, its chevron turns and new content fades in.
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
    const rise = [
      [0, 10],
      [0.08, 3],
      [0.16, 0.7],
      [0.22, 0],
    ];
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
    const turn = (value) => ({
      duration: 0.24,
      tracks: [
        track(
          CanvasStyle,
          "rotation",
          [0, 0.44, 0.75, 0.94, 1].map((part, i) => [0.06 * i, part * value]),
        ),
      ],
    });
    return {
      "open-on": way(GuiLayout, "height_fraction", 1),
      "open-back": way(GuiLayout, "height_fraction", -1),
      "turn-on": turn(quarter),
      "turn-back": turn(-quarter),
      appear: {
        duration: 0.18,
        tracks: [
          track(CanvasStyle, "opacity", [
            [0, -1],
            [0.18, 0],
          ]),
        ],
      },
      arrive: {
        duration: 0.22,
        tracks: [
          track(CanvasStyle, "opacity", [
            [0, -1],
            [0.22, 0],
          ]),
          track(CanvasStyle, "y", rise),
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
          track(CanvasStyle, "y", rise),
        ],
      },
    };
  }, [contract]);
  return (
    <Entity id="access-motion">
      {Object.entries(clips).map(([name, clip]) => (
        <AnimationAsset key={name} id={`access-${name}`} clip={clip} />
      ))}
    </Entity>
  );
}
const spring = (animation, away) =>
  animation.motion({
    mode: { kind: "spring", target: away ? 1 : 0, frequency: 3.4, damping: 1 },
    min: 0,
    max: 1,
  });
// IPP has no springs for a rotation, so this one plays its clip back and forth.
const swing = (animation, away) => animation.playAtSpeed(away ? 1 : -1);
/**
 * Moves a field of `target` between its two ends, 0 and 1. The target keeps the
 * end where it started, and the clip adds the way to the other one.
 */
function Way({ target, clip, start, to, run }) {
  const ref = useRef();
  const now = useRef(start);
  useEffect(() => {
    if (now.current === to) return;
    now.current = to;
    void run(ref.current, to !== start);
  }, [to, start, run]);
  return (
    <Resources>
      <Entity bindTo={target}>
        <Animation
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
