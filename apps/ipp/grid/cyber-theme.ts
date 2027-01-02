import { assetRef } from "@ipp/react";
import { cybertronSkin } from "@ipp/react/gui-cybertron";
import { glassColor } from "@ipp/react/gui-glass";
import type {
  GuiKitColor,
  GuiKitContract,
  useGuiKit,
} from "@ipp/react/gui-kit";
import type { GuiThemePartsRow } from "@ipp/sdk";
import { atNight, hushed, palette, tones } from "../web/cyber-glass.mjs";
import { roles, strength } from "../web/language.mjs";
import { colors as sign } from "../web/logo.mjs";
import { type Kind, kinds } from "./cyber-paint.ts";
import type { Look } from "./look.ts";
import { airRoom } from "./neon-paint.ts";
import type { Role } from "./shade.ts";
import type { Vec2, Vec3, Vec4 } from "./types.ts";

// The Cyber Glass look, built from the tiles of the floor. A button is a block
// that sinks when it is pressed, a field is a well, a row is a flat tile and a
// panel is a calm wall. All of them are dark, square and aligned, and light
// tells what is going on, as in docs/architecture/visual-language.md.
// Every color below is one of the plain look, and `atNight` knows the other one.
const nights = new Map<unknown, { day: GuiKitColor; night: GuiKitColor }>();
const opaque = (value: string): GuiKitColor => {
  const [red, green, blue] = glassColor(value);
  return [red, green, blue, 1];
};
const color = (value: string) => {
  const tone = opaque(value);
  nights.set(tone, { day: tone, night: opaque(atNight(value)) });
  return tone;
};
/** The light of each role, for paint. */
const lights = Object.fromEntries(
  Object.entries(roles).map(([name, { light }]) => [name, color(light)]),
) as Record<Role, GuiKitColor>;
const { you, agent, waits, failed, done, glass } = lights;
const text = color(palette.text);
const neutral = color(palette.neutral);
const faint = color(tones.faint);
/** The mark of AOS has colors of its own, which are the same in both looks. */
const mark = { cyan: glassColor(sign.cyan), amber: glassColor(sign.amber) };
const clear: GuiKitColor = [0, 0, 0, 0];
/** What keeps its light while the beacon is on. */
const loud = new Set<unknown>([you, agent, waits, failed]);
/** A color of the plain look, or anything else of a row, as a look shows it. */
const shownBy =
  ({ neon, beacon }: Partial<Look>) =>
  <T>(value: T): T | GuiKitColor => {
    const tones = nights.get(value);
    if (!tones) return value;
    const [red, green, blue, alpha] = neon ? tones.night : tones.day;
    const part = beacon && !loud.has(value) ? hushed : 1;
    return [part * red, part * green, part * blue, alpha];
  };

/** What IPP draws a part of a control with in one of its states. */
type Row = Omit<GuiThemePartsRow, "part">;
/** Rows by `part:state:variant`. Lists of states or variants share a row. */
type Rows = { [name: string]: Row | undefined };
// The paint draws the edges and the light of a part, so the native ones rest.
const bare: Row = {
  border_width: 0,
  corner_cut: [0, 0, 0, 0],
  corner_radius: [0, 0],
  fill_mode: 0,
  glow_color: clear,
  glow_intensity: 0,
  glow_radius: 0,
  glow_inner_radius: 0,
};
// What a part paints outside of its rectangle: a front, a step that fell, or the
// line around it.
const room: { [kind: string]: Vec2 } = {
  ...Object.fromEntries(
    ["block", "main", "tile", "option", "cells"].map((kind): [string, Vec2] => [
      kind,
      [1, 9],
    ]),
  ),
  focus: [20, 24],
};
const part = (
  kind: Kind,
  tone: GuiKitColor,
  values: readonly number[] = [],
): Row => ({
  ...bare,
  paint: true,
  color: tone,
  paint_data: [
    kinds[kind],
    ...([0, 0, 0].map((n, i) => values[i] ?? n) as Vec3),
  ],
  outset: room[kind] ?? [0, 0],
});
const plainBox = (tone: GuiKitColor, more?: Row): Row => ({
  ...bare,
  paint: false,
  color: tone,
  ...more,
});
const only = (row: Row): Rows => ({ background: row });

/** What the light and the place of a control show. */
type Shown = {
  tone: GuiKitColor;
  light: number;
  place: number;
  /** Its outline is in pieces. */
  lost?: boolean;
};
/** What can become of a press. Each has a theme for the light on a ground. */
const results = ["held", "done", "failed", "unknown"] as const;
export type Result = (typeof results)[number];
type State = "rest" | "over" | "pressed" | "chosen" | Result;
/**
 * What the light and the place of a control say, for every kind of control in
 * the Shell, on a panel, in Chat and on a Stage. The hand moves a control from
 * wherever it is: up when the pointer is over it, down when it is pressed.
 */
export const shows: Readonly<Record<State, Shown>> = Object.freeze({
  rest: { tone: glass, light: 0, place: 0 },
  over: { tone: you, light: 0, place: -1 },
  pressed: { tone: you, light: 1, place: 1 },
  chosen: { tone: you, light: 2, place: 0 },
  /** What became of a press. It is up again only once that is known. */
  held: { tone: you, light: 1, place: 1 },
  done: { tone: done, light: strength.steady, place: 0 },
  failed: { tone: failed, light: 1, place: 1 },
  unknown: { tone: glass, light: 0, place: 1, lost: true },
});
/** The row of a control that `shows` one of these. */
const face = (kind: Kind, front: number, { tone, light, place }: Shown) =>
  part(kind, tone, [front, light, place]);

const states = "idle,hovered,pressed,disabled";
const live = "idle,hovered,pressed";
const labels = (tone = text, dim = faint): Rows => ({
  label: { color: tone },
  [`label:${live}`]: { color: tone },
  "label:disabled": { color: dim },
  [`label:${live}:checked`]: { color: tone },
  "label:disabled:checked": { color: dim },
});
const faces = (name: string, base: Row, more: Row[]): Rows => {
  const [idle, over, down, off, on, onOver, still] = more;
  return {
    [name]: base,
    [`${name}:idle`]: idle,
    [`${name}:hovered`]: over,
    [`${name}:pressed`]: down,
    [`${name}:disabled`]: off,
    [`${name}:idle:checked`]: on,
    [`${name}:hovered:checked`]: onOver,
    [`${name}:pressed:checked`]: down,
    [`${name}:disabled:checked`]: still ?? { ...off, color: faint },
  };
};
/**
 * The states of a native control. One that is off does not stand up, but what
 * the user chose is still chosen.
 */
const answers = (name: string, kind: Kind, front = 0) => {
  const { rest, over, pressed, chosen } = shows;
  return faces(name, face(kind, front, rest), [
    face(kind, front, rest),
    face(kind, front, over),
    face(kind, front, pressed),
    face(kind === "main" ? "block" : kind, 0, rest),
    face(kind, front, chosen),
    face(kind, front, { ...chosen, place: over.place }),
    face(kind, 0, chosen),
  ]);
};
const focus = (front = 0) => part("focus", you, [front]);
const control = (kind: Kind, front = 0): Rows => ({
  ...answers("background", kind, front),
  focusRing: focus(front),
  ...labels(),
});
/** How high a block stands, in pixels. */
const high = 4,
  low = 3;
const button = control("block", high);
const smallButton = control("block", low);
const mainButton = control("main", high);
// A row of a list or menu shows only while it is active or chosen.
const option = control("option");
const input: Rows = {
  ...answers("background", "well", low),
  focusRing: focus(),
  caret: { color: text },
  selection: { color: color(tones.selection) },
  ...labels(),
};
const bar = (tone: GuiKitColor) => plainBox(tone);
const scroller: Rows = {
  scrollTrackX: bar(clear),
  scrollTrackY: bar(clear),
  ...Object.fromEntries(
    ["scrollThumbX", "scrollThumbY"].flatMap((thumb) => [
      [thumb, bar(color(tones.thumb))],
      [`${thumb}:hovered`, bar(color(tones.thumbOver))],
      [`${thumb}:pressed`, bar(you)],
    ]),
  ),
};
const slab = (tone = glass, light = 0) => only(part("slab", tone, [0, light]));
// Something that is said on a panel: the rim has the light of who or what it is
// about. A mere warning is not a role, so it is strong white.
const said = (tone: GuiKitColor, light = strength.steady) =>
  only(part("tile", tone, [0, light]));
const toast = (tone: GuiKitColor): Rows => {
  const [rest, over] = [0, -1].map((place) =>
    part("block", tone, [high, strength.steady, place]),
  );
  return {
    background: rest,
    "background:hovered": over,
    "background:pressed": over,
  };
};
// Lit cells, and the empty places behind them.
const run = (tone: GuiKitColor) => only(part("run", tone, [0, 1]));
const places = only(part("run", glass));
// Rings are made of pieces too.
const dashes: Vec2 = [40, 0.74];
const ring = (tone: GuiKitColor): Rows => ({
  background: {
    color: tone,
    paint_data: [kinds.ring, 0, 0, 0],
    arc_dashes: dashes,
  },
});
const tick = {
  ...faces("icon", { color: you, border_width: 2.5 }, [
    { color: you },
    { color: you },
    { color: you },
    { color: faint },
    { color: you },
    { color: you },
  ]),
};
const thumb = (what: Shown) => face("block", 2, what);
const segment = control("block", high);

const looks: { [theme: string]: Rows | undefined } = {
  button: mainButton,
  "kit/secondary": button,
  "kit/amber": button,
  "kit/secondarySmall": smallButton,
  "kit/secondarySmallAmber": smallButton,
  "kit/secondaryIcon": button,
  "kit/secondaryIconAmber": button,
  "kit/dockedIcon": option,
  "kit/dockedIconAmber": option,
  textInput: input,
  "kit/cellEditor": input,
  "kit/selectTrigger": input,
  checkbox: {
    ...answers("background", "well", 2),
    [`background:${live}:checked`]: part("well", you, [2, strength.steady]),
    "background:disabled:checked": part("well", glass, [2]),
    ...tick,
    ...labels(),
    focusRing: focus(),
  },
  switch: {
    ...answers("background", "well", low),
    [`background:${live}:checked`]: part("well", you, [low, strength.steady]),
    "background:disabled:checked": part("well", glass, [low]),
    icon: thumb(shows.rest),
    // IPP shows the thumb of a switch that is off only if it has its own row.
    "icon:idle:unchecked": thumb(shows.rest),
    "icon:hovered:unchecked": thumb(shows.over),
    "icon:pressed:unchecked": thumb(shows.over),
    "icon:disabled:unchecked": face("block", 0, shows.rest),
    [`icon:${live}:checked`]: thumb(shows.chosen),
    "icon:disabled:checked": face("block", 0, shows.rest),
    ...labels(),
    focusRing: focus(),
  },
  slider: {
    // Your choice reaches from the start to the thumb.
    background: part("run", glass),
    "background:disabled": part("run", glass),
    fill: part("run", you, [0, 1]),
    "fill:disabled": part("run", faint, [0, 1]),
    ...answers("icon", "main", high),
    focusRing: focus(high),
  },
  dial: {
    background: {
      ...bare,
      paint: false,
      color: color(palette.deck),
      border_color: glass,
      border_width: 1.25,
      corner_radius: [512, 512],
    },
    "background:hovered": { border_color: you, glow_intensity: 0 },
    "background:pressed": { border_color: you, glow_intensity: 0 },
    ticks: { color: glass, border_width: 3, arc_dashes: [24, 0.06] },
    track: { color: glass, border_width: 3.5, arc_dashes: dashes },
    fill: { color: you, border_width: 3.5, arc_dashes: dashes },
    icon: { color: text, border_width: 2 },
    focusRing: {
      ...bare,
      color: you,
      border_color: you,
      border_width: 1.5,
      corner_radius: [512, 512],
    },
  },
  scroll: { ...only(part("well", glass, [low])), ...scroller },
  "kit/gridBody": { background: bar(clear), ...scroller },
  "kit/container": slab(),
  "kit/containerUnlit": slab(),
  "kit/frame": only(part("well", glass, [low])),
  "kit/segmentFirst": segment,
  "kit/segment": segment,
  "kit/segmentLast": segment,
  "kit/segmentOnly": segment,
  "kit/tabRail": {
    background: {
      paint: false,
      gradient_color1: glass,
      gradient_color0: clear,
    },
  },
  "kit/tab": option,
  "kit/radio": {
    ...answers("background", "pick", 2),
    // The paint draws the mark of the chosen one.
    ...faces(
      "icon",
      { color: clear },
      Array.from({ length: 6 }, () => ({ color: clear })),
    ),
    "icon:disabled:checked": { color: clear },
    ...labels(),
    focusRing: focus(),
  },
  "kit/radioLabel": labels(),
  "kit/treeChevron": labels(),
  "kit/treeChevronSelected": labels(),
  "kit/menuRow": option,
  "kit/menuRowAmber": option,
  "kit/optionCheckRow": {
    ...option,
    [`background:${states}:checked`]: undefined,
    [`icon:${live}:checked`]: { color: you },
    "icon:disabled:checked": { color: faint },
  },
  "kit/selectChevron": { background: { color: text } },
  "kit/selectChevronOpen": { background: { color: text } },
  "kit/selectChevronDisabled": { background: { color: faint } },
  "kit/gridFrame": only(
    plainBox(clear, { border_color: glass, border_width: 1.25 }),
  ),
  "kit/gridHeader": only(bar(color(tones.grid))),
  "kit/gridRow": option,
  "kit/cellFocus": only(focus()),
  "kit/progressFrame": places,
  "kit/valueAccent": run(agent),
  "kit/valueNeutral": run(faint),
  "kit/valueAmber": run(agent),
  "kit/valueError": run(failed),
  "kit/check": { background: { color: you } },
  "kit/checkLit": { background: { color: you } },
  "kit/arcTrack": ring(glass),
  "kit/arcAccent": ring(agent),
  "kit/arcError": ring(failed),
  "kit/badgeAccent": said(agent),
  "kit/badgeNeutral": said(glass),
  "kit/badgeAmber": said(agent),
  "kit/badgeError": said(failed),
  "kit/markerLit": only(bar(you)),
  "kit/markerUnlit": only(
    plainBox(clear, { border_color: faint, border_width: 1.25 }),
  ),
  "kit/alertInformation": said(glass),
  "kit/alertWarning": said(agent),
  "kit/alertError": said(failed),
  "kit/toastAccent": toast(glass),
  "kit/toastAmber": toast(agent),
  "kit/toastError": toast(failed),
  "kit/expanderHeader": button,
  "kit/stepperStep": smallButton,
  "kit/stepperComplete": {
    ...smallButton,
    ...only(part("block", agent, [low, strength.steady])),
  },
  "kit/stepperConnector": { background: { color: glass } },
  "kit/stepperConnectorComplete": { background: { color: agent } },
  "kit/division": { background: { color: glass } },
  "kit/quiet": { background: { color: color(tones.quiet) } },
  "kit/rule": { background: { color: color(tones.rule) } },
  "kit/floatingSmall": only(part("block", glass, [low])),
  // An open list and its trigger share one sheet, and the paint tells them
  // apart. The kit clears the paint values of the trigger.
  "kit/floating": {
    background: part("slab", you),
    caret: { color: text },
    selection: { color: color(tones.selection) },
    ...labels(),
  },
};

/** What a ground is: its kind, its front and what it always shows. */
type Ground = readonly [kind: Kind, front: number, look?: State | Shown];
const steady = { light: strength.steady, place: 0 };
// The grounds of controls that are only rectangles, in a window or in the
// Shell: their kind, their front and what they always show.
const controls = {
  key: ["block", high],
  primary: ["main", high],
  selected: ["block", high, "chosen"],
  row: ["tile", 0],
  current: ["tile", 0, "chosen"],
  /** It shows only under the hand, or when it says what became of a press. */
  touch: ["option", 0],
  field: ["well", low],
  composer: ["well", high],
  // A flag stands up for you.
  flag: ["block", high, { tone: waits, light: 1.5, place: -1 }],
  attention: ["block", high, { ...steady, tone: waits }],
  /** A row that has something to say, but waits for nobody. */
  strong: ["tile", 0, { ...steady, tone: agent }],
} satisfies Record<string, Ground>;
/** What a control stands on. */
export type Control = keyof typeof controls;
/** A rectangle that shows the same whatever happens. */
type Still =
  | "cells"
  | "track"
  | "level"
  | "tip"
  | "column"
  | "highlight"
  | "emptyColumn"
  | "ownVoice"
  | "agentVoice"
  | "header"
  | "rail"
  | "page"
  | "dialog"
  | "logo";
/** How a rectangle looks. */
export type Finish = Control | Result | Still;
/** A bar of a chart that knows its scale. */
export const isMeter = <T extends { finish?: string; value?: number }>(
  part: T,
): part is T & {
  finish: "column" | "highlight" | "emptyColumn";
  value: number;
} =>
  part.value !== undefined &&
  ["column", "highlight", "emptyColumn"].includes(part.finish ?? "");
const shownOf = (look: State | Shown) =>
  typeof look === "string" ? shows[look] : look;
const grounds: { [finish: string]: Ground | undefined } = controls;
export const isControl = (finish?: string): finish is Control =>
  grounds[finish ?? ""] !== undefined;
type Pressed = { finish?: string; press?: Result };
type Standing = { kind: number; front: number; light: number; place: number };
/**
 * What the ground of a control shows, also after a `press`: the kind and front
 * that it always has, and its light and place. Nothing if it is no control.
 */
export function groundOf(part: Pressed & { finish: Control }): Standing;
export function groundOf(part: Pressed): Standing | undefined;
export function groundOf({ finish, press }: Pressed): Standing | undefined {
  const ground = grounds[finish ?? ""];
  if (!ground) return;
  const [kind, front, look = "rest"] = ground;
  const { light, place } = (press && shows[press]) || shownOf(look);
  return { kind: kinds[kind], front, light, place };
}

// Finishes for the rectangles of a window or the Shell, which have no states.
// A profile holds a margin and the opacity.
type Shade = { tint?: GuiKitColor; light?: GuiKitColor; profile?: Vec4 };
type Finished = Shade & { row: Row };
const finishes: Record<Finish, Finished> = {
  ...(Object.fromEntries(
    Object.entries<Ground>(controls).map(
      ([name, [kind, front, look = "rest"]]) => [
        name,
        { row: face(kind, front, shownOf(look)) },
      ],
    ),
  ) as Record<Control, Finished>),
  // Over the finish of a ground: whose light is on it after a press.
  ...(Object.fromEntries(
    results.map((name) => [
      name,
      {
        row: face("block", 0, shows[name]),
        profile: [0, 1, 0, shows[name].lost ? 1 : 0],
      },
    ]),
  ) as Record<Result, Finished>),
  cells: { row: part("cells", agent) },
  // What the user sets with a slider of the Shell, and the places for it.
  track: { row: part("run", glass) },
  level: { row: part("run", you, [0, 1]) },
  tip: { row: part("block", glass, [low]) },
  // A column of lamps for a value, the one that matters and a zero total. See
  // `Meter` for those that say how high their scale is.
  column: { row: part("mark", neutral) },
  highlight: { row: part("mark", agent) },
  emptyColumn: { row: part("mark", glass) },
  // How loud the user and the agent are.
  ownVoice: { row: part("mark", you) },
  agentVoice: { row: part("mark", agent) },
  // Fills without an outline, so the page keeps a single border.
  header: { row: plainBox(color(tones.header)) },
  rail: { row: plainBox(color(tones.rail)) },
  // A page in the World has a frame of light around it, see WindowPane.
  page: { row: part("slab", glass, [0, 0, 1]) },
  dialog: { row: part("slab", glass) },
  logo: {
    row: part("logo", mark.cyan),
    tint: mark.cyan,
    light: mark.amber,
    profile: [0, 1, kinds.logo, 0],
  },
};
type Own = Finish | "composerInput" | "plain" | "emptyInput" | "mainButton";
type Scope = ReturnType<typeof useGuiKit>;
export type ThemeName = Own | Parameters<Scope["theme"]>[0];
/** IPP's kit with our skin, which has a theme for every finish too. */
export type Kit = Omit<Scope, "theme"> & { theme(name: ThemeName): string };
export const finishNames = [
  ...Object.keys(finishes),
  "composerInput",
  "plain",
  "emptyInput",
  "mainButton",
];

// The values of a row at night: other tones, and room for the light around it.
const lit = (row: Row): Row =>
  row.paint && row.outset
    ? { ...row, outset: row.outset.map((n) => Math.max(n, airRoom)) as Vec2 }
    : row;
const inLook = (look: Partial<Look>, row: Row) =>
  Object.fromEntries(
    Object.entries(look.neon ? lit(row) : row).map(([name, value]) => [
      name,
      shownBy(look)(value),
    ]),
  );

type Theme = ReturnType<typeof cybertronSkin>["themes"][string];
// A look that paints a part starts it over, so nothing of the kit's own look
// shines through in any state. Only where the part sits is kept.
function restyle(
  contract: GuiKitContract,
  shown: Partial<Look>,
  base: Theme,
  look: Rows = {},
): Theme {
  const rows = new Map(base.rows.map((row) => [row.part, row]));
  const painted = Object.keys(look).filter(
    (name) => !name.includes(":") && look[name]?.paint,
  );
  for (const part of painted)
    for (const state of states.split(","))
      for (const variant of [undefined, "checked", "unchecked"]) {
        const index = contract.guiPaintPartIndex({
          part,
          state,
          ...(variant && { variant }),
        });
        const align_x = rows.get(index)?.align_x;
        rows.set(index, { part: index, ...(align_x ? { align_x } : {}) });
      }
  for (const [name, value] of Object.entries(look)) {
    if (!value) continue;
    const [part, state, variant] = name.split(":");
    for (const s of state?.split(",") ?? [undefined]) {
      const index = contract.guiPaintPartIndex({
        part,
        ...(s && { state: s }),
        ...(variant && { variant }),
      });
      const row = inLook(shown, value);
      rows.set(index, { ...rows.get(index), ...row, part: index });
    }
  }
  return { ...base, rows: [...rows.values()] };
}

const tokens = {
  page: color(palette.page),
  surface: color(palette.surface),
  accent: you,
  text,
  neutral,
  line: glass,
  amber: color(roles.waits.text),
  error: color(roles.failed.text),
  rowTint: color(tones.tint),
};
/** The name of the asset with the paint of a look. */
export const paintName = (neon: boolean) => (neon ? "neon" : "cyber");

// Native rows own the shape, edge, glow and every state. One paint shades
// all of them, so controls of any kind share a material and its parameters.
export function cyberTheme(contract: GuiKitContract, look: Partial<Look> = {}) {
  const { neon = false, beacon = false, glow = 1 } = look;
  const tone = shownBy(look);
  // The last value of a profile carries them to the paint, see `lookPaint`.
  const light = (beacon ? 2 : 0) + 0.9 * (1 - glow);
  const skin = cybertronSkin(contract);
  const background = contract.guiPaintPartIndex({ part: "background" });
  const paint = (scope: string) => ({
    source: assetRef(`${scope}/${paintName(neon)}`),
    tint: tone(you),
    light: tone(you),
  });
  const shaded = (
    theme: Theme,
    { tint = you, light: own = you, profile = [0, 1, 0, 0] }: Shade = {},
  ): Theme => ({
    ...theme,
    rows: theme.rows.map((row) =>
      row.part === background ? { paint: true, ...row } : row,
    ),
    paint: (scope) => ({
      ...paint(scope),
      tint: tone(tint),
      light: tone(own),
      profile: [...(profile.slice(0, 3) as Vec3), profile[3] + light],
    }),
  });
  const themes = Object.fromEntries(
    Object.entries(skin.themes).map(([name, theme]) => {
      // The blocks of a choice stand apart like the tiles of the floor.
      const margin = looks[name] === segment ? 1 : 0;
      return [
        name,
        shaded(restyle(contract, look, theme, looks[name]), {
          profile: [margin, 1, name === "kit/floating" ? kinds.slab : 0, 0],
        }),
      ];
    }),
  );
  for (const [name, { row, ...values }] of Object.entries(finishes)) {
    // Both share one set of names, so a clash would restyle the kit's part.
    if (name in skin.kit) throw Error(`The kit already has a "${name}" theme`);
    themes[name] = shaded(
      restyle(contract, look, { em: 16, rows: [] }, { background: row }),
      values,
    );
  }
  // The surrounding well already paints this field and the line around it.
  const open = bar(clear);
  const framed = { background: open, [`background:${states}`]: open };
  themes.composerInput = restyle(contract, look, themes.textInput, {
    ...framed,
    focusRing: { ...bar(clear), opacity: 0 },
  });
  // An example of what to type is not what has been typed.
  themes.emptyInput = restyle(contract, look, themes.textInput, labels(faint));
  // The kit calls it "button" and has no name for it.
  themes.mainButton = themes.button;
  // One box in whatever color its entity names.
  themes.plain = restyle(contract, look, { em: 16, rows: [] }, only(bar(text)));
  return {
    ...skin,
    tokens: {
      ...skin.tokens,
      ...Object.fromEntries(
        Object.entries(tokens).map(([name, day]) => [name, tone(day)]),
      ),
      partCut: 0,
      dialHousingScale: 0.7,
    },
    themes,
    plots: (scope: string) => ({
      paint: { ...paint(scope), profile: [0, 1, kinds.mark, 0] as const },
    }),
  };
}
