// What a panel of the Shell is made of: boxes, text, icons and the few ways in
// which they move. Every size is in pixels of the panel.

import {
  Animation,
  AnimationAsset,
  type AnimationHandle,
  assetRef,
  Children,
  Entity,
  PresentationGate,
  Resources,
  useEntityId,
} from "@ipp/react";
import {
  Behavior,
  Layout,
  type LayoutProps,
  Skin,
  Style,
  type StyleProps,
} from "@ipp/react/gui";
import { type GlassColor, glassColor } from "@ipp/react/gui-glass";
import { useGuiKit } from "@ipp/react/gui-kit";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Face } from "../../../packages/ipp/letters.ts";
import type * as web from "../web/cyber-glass.mjs";
import { colorsOf } from "../web/cyber-glass.mjs";
import { seconds, springs } from "../web/language.mjs";
import { Icon } from "./cyber-glass.tsx";
import type { Kit } from "./cyber-theme.ts";
import { DriveAssets, type Keys, useMoved } from "./drive.tsx";
import { Cells, Ground } from "./ground.tsx";
import { Letters, widthOf, wrap, written } from "./letters.tsx";
import { useNeon } from "./look.ts";
import { markOf } from "./marks.ts";
import type { Focus } from "./panel-focus.tsx";
import type { Part } from "./parts.ts";
import type { Contract } from "./types.ts";

export const [ROW, COLUMN, STACK] = [1, 2, 3];
export const small = 14,
  body = 16;
/** Labels beside a text of those sizes. Capitals look larger than they are. */
export const smallCaps = 12,
  caps = 14;
const natural = 1.15;
type Colors = {
  palette: Record<keyof typeof web.palette, string>;
  tones: Record<keyof typeof web.tones, string>;
  plates: Record<keyof typeof web.plates, string[]>;
};
const [plain, night] = [false, true].map((neon) => {
  const { palette, tones, plates } = colorsOf(neon) as Colors;
  const colors = {
    ...palette,
    ...tones,
    panel: plates.panel[0],
    edge: plates.panel[1],
    field: plates.field[0],
  };
  return Object.fromEntries(
    Object.entries(colors).map(([name, value]) => [name, glassColor(value)]),
  ) as Record<keyof typeof colors, GlassColor>;
});
/** A color of the panel by its name. */
export type Tone = keyof typeof plain;
const useColors = () => (useNeon() ? night : plain);
/** What becomes of a request, as web/access-policy.mjs says. */
export type Status =
  | "approved"
  | "pending"
  | "denied"
  | "revoked"
  | "replaced"
  | "expired";
/** What a word of the desk is about: its mark, and the tone of its text. */
export const states: Record<Status, { mark?: Part["state"]; tone: Tone }> = {
  approved: { mark: "done", tone: "text" },
  pending: { mark: "attention", tone: "waits" },
  denied: { mark: "error", tone: "error" },
  // These are over, so they have no light.
  revoked: { tone: "neutral" },
  replaced: { tone: "neutral" },
  expired: { tone: "neutral" },
};

/** What IPP has of a question: its text, and the buttons that answer it. */
export type Stated = {
  question: string;
  required: bigint[];
  choices: bigint[];
};
/** What everything in one panel shares. */
type Panel = {
  font: string;
  icons: string;
  reduced: boolean;
  /** The host does something, so nothing can be pressed. */
  busy: boolean;
  compact: boolean;
  stated?(question: Stated): void;
  /** The buttons that answer a question, by what they do. */
  answers: Map<string, bigint>;
  focus: Focus;
};
export const PanelContext = createContext<Panel | undefined>(undefined);
export function usePanel() {
  const panel = useContext(PanelContext);
  if (!panel) throw Error("This belongs in a panel");
  return panel;
}
export type BoxProps = LayoutProps & {
  id?: string;
  fill?: Tone;
  edge?: Tone;
  alpha?: number;
  style?: StyleProps | false;
  children?: ReactNode;
  extra?: ReactNode;
};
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
}: BoxProps) {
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
function Paint({
  fill,
  edge,
  alpha,
}: Pick<BoxProps, "fill" | "edge"> & { alpha: number }) {
  const kit: Kit = useGuiKit();
  const linear = useColors();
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
  }, [kit, linear, fill, edge, alpha]);
  return <Skin theme={kit.theme("plain")} parts={parts} />;
}
export const Rule = () => <Box fill="line" height={1} fit_width={false} />;
/** Takes the room that is left in a row, or in a column. */
export const Push = ({ down }: { down?: boolean }) => (
  <Box flex={1} {...(down ? { width: 0 } : { height: 0 })} />
);

/** How wide the words on a button are. */
export const labelWidth = (text: string) =>
  Math.ceil(widthOf(text, { size: caps, face: "label" }));

type LineProps = LayoutProps & {
  text: string;
  face?: Face;
  size?: number;
  tone?: Tone;
  /** How high the line is, in sizes of its letters. */
  lead?: number;
  under?: number;
};
/** One line of text. `under` is the letter that has a line below it. */
export function Line({
  text,
  face,
  size = face === "label" ? caps : body,
  tone = "text",
  lead = 1.5,
  under,
  ...layout
}: LineProps) {
  const id = useEntityId();
  const { font } = usePanel();
  const [red, green, blue] = useColors()[tone];
  const height = size * lead;
  const shown = written(text, face);
  const widthAt = (from: number, to?: number) =>
    widthOf(shown.slice(from, to), { size, face });
  const line = (
    <Entity id={`${id}/line`}>
      <PresentationGate open />
      <Layout
        kind={0}
        padding_top={(height - size * natural) / 2}
        // IPP breaks a text that is wider than the room it had before.
        width={Math.ceil(widthAt(0))}
        height={height}
      />
      <Letters {...{ font, text, size, face }} />
    </Entity>
  );
  return (
    <Entity id={id}>
      <PresentationGate open />
      <Style {...{ red, green, blue }} />
      <Layout kind={STACK} fit_width height={height} {...layout} />
      <Children>
        {line}
        {under !== undefined && (
          <Box
            fill="text"
            width={widthAt(under, under + 1)}
            height={1.5}
            margin_left={widthAt(0, under)}
            margin_top={height * 0.5 + size * 0.47}
          />
        )}
      </Children>
    </Entity>
  );
}
/** Text over as many lines as it takes. `after` follows the last word. */
export function Words({
  text,
  width,
  after,
  ...line
}: Omit<LineProps, "width"> & { width: number; after?: string }) {
  const { size = body, face } = line;
  const lines = wrap(String(text), { size, face }, width);
  const last = lines.length - 1;
  const fits =
    after &&
    widthOf(lines[last], { size, face }) + 10 + tagWidth(after) <= width;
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
const tag = { size: smallCaps, face: "label" } as const;
export const tagWidth = (text: string) => Math.ceil(widthOf(text, tag)) + 17;
export const Tag = ({ text }: { text: string }) => (
  <Box kind={ROW} edge="line" padding_left={7} padding_right={7}>
    <Line text={text} {...tag} tone="neutral" />
  </Box>
);
/** A number. With a `badge` that many wait for the user. */
export const Count = ({ value, badge }: { value: number; badge?: boolean }) => (
  <Line
    text={String(value)}
    size={small}
    tone={badge ? "waits" : "neutral"}
    face="name"
    align_y={0}
  />
);
const mark = { width: 20, height: 8 };
/** The shape that a floor shows for the same `state`. */
export function Mark({ state }: Pick<Part, "state">) {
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
export function Glyph({
  name,
  size = 20,
  tone = "text",
  open,
  ...layout
}: LayoutProps & {
  /** An icon of web/icons.mjs, without "Icon". */
  name: string;
  size?: number;
  tone?: Tone;
  open?: boolean;
}) {
  const id = useEntityId();
  const { start, at, moves } = useEnds(open ? 1 : 0);
  const { icons } = usePanel();
  const [red, green, blue] = useColors()[tone];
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
export function Motions({ contract }: { contract: Contract }) {
  const clips = useMemo(() => {
    const { GuiLayout, CanvasStyle } = contract;
    type Component = {
      id: number;
      fields: Record<string, { offset: number }>;
    };
    const track = ({ id, fields }: Component, name: string, keys: Keys) => ({
      property: { component: id, offsets: [fields[name].offset] },
      keys: keys.map(([time, value]) => ({
        time,
        value: { kind: "f32", value } as const,
      })),
    });
    const way = (component: Component, name: string, value: number) => ({
      duration: 1,
      tracks: [
        track(component, name, [
          [0, 0],
          [1, value],
        ]),
      ],
    });
    // Fast at first, then easing into its place.
    const flip = (value: number) => ({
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
/** Takes an animation to its end, or back to its start if it is not `away`. */
type Move = (animation: AnimationHandle, away: boolean) => Promise<void>;
const spring: Move = (animation, away) =>
  animation.motion({
    mode: { kind: "spring", target: away ? 1 : 0, ...springs.turn },
    min: 0,
    max: 1,
  });
// IPP has no springs for a scale, so this one plays its clip back and forth.
const swing: Move = (animation, away) => animation.playAtSpeed(away ? 1 : -1);
/**
 * Moves a field of `target` between its two ends, 0 and 1. The target keeps the
 * end where it started, and the clip adds the way to the other one.
 */
function Way({
  target,
  clip,
  start,
  to,
  run,
}: {
  target: string;
  clip: "open" | "flip";
  start: number;
  to: number;
  run: Move;
}) {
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
function useEnds(to: number) {
  const { reduced } = usePanel();
  const [start] = useState(to);
  return { start, at: reduced ? to : start, moves: !reduced };
}
/** Plays once when it is there for the first time. */
export function Enter({
  clip,
  children,
  ...box
}: Omit<BoxProps, "id" | "extra" | "clip"> & { clip: "appear" | "visit" }) {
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
export function Region({
  open,
  children,
}: Pick<BoxProps, "children"> & { open: boolean }) {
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
