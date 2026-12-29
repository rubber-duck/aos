import { assetRef } from "@ipp/react";
import { cybertronSkin } from "@ipp/react/gui-cybertron";
import { glassColor } from "@ipp/react/gui-glass";
import { palette } from "../web/cyber-glass.mjs";
import { roles, strength } from "../web/language.mjs";
import { kinds } from "./cyber-paint.js";

// The Cyber Glass look, built from the tiles of the floor. A button is a block
// that sinks when it is pressed, a field is a well, a row is a flat tile and a
// panel is a calm wall. All of them are dark, square and aligned, and light
// tells what is going on, as in docs/architecture/visual-language.md.
const color = (value, alpha = 1) => [...glassColor(value).slice(0, 3), alpha];
/** The light of each role, for paint. */
const lights = Object.fromEntries(
  Object.entries(roles).map(([name, { light }]) => [name, color(light)]),
);
const { you, agent, waits, failed, done, glass } = lights;
const text = color(palette.text);
const neutral = color(palette.neutral);
const faint = color("#7b959c");
const clear = [0, 0, 0, 0];

// The paint draws the edges and the light of a part, so the native ones rest.
const bare = {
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
const room = {
  ...Object.fromEntries(
    ["block", "main", "tile", "option", "cells"].map((kind) => [kind, [1, 9]]),
  ),
  focus: [20, 24],
};
const part = (kind, tone, values = []) => ({
  ...bare,
  paint: true,
  color: tone,
  paint_data: [kinds[kind], ...[0, 0, 0].map((n, i) => values[i] ?? n)],
  outset: room[kind] ?? [0, 0],
});
const plainBox = (tone, more) => ({
  ...bare,
  paint: false,
  color: tone,
  ...more,
});
const only = (row) => ({ background: row });

/**
 * What the light and the place of a control say, for every kind of control in
 * the Shell, on a panel, in Chat and on a Stage. The hand moves a control from
 * wherever it is: up when the pointer is over it, down when it is pressed.
 */
export const shows = Object.freeze({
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
/** What can become of a press. Each has a theme for the light on a ground. */
const results = ["held", "done", "failed", "unknown"];
/** The row of a control that `shows` one of these. */
const face = (kind, front, { tone, light, place }) =>
  part(kind, tone, [front, light, place]);

// `part:state:variant` rows. Lists of states or variants share a row.
const states = "idle,hovered,pressed,disabled";
const live = "idle,hovered,pressed";
const labels = (tone = text, dim = faint) => ({
  label: { color: tone },
  [`label:${live}`]: { color: tone },
  "label:disabled": { color: dim },
  [`label:${live}:checked`]: { color: tone },
  "label:disabled:checked": { color: dim },
});
const faces = (name, base, more) => {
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
const answers = (name, kind, front = 0) => {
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
const control = (kind, front = 0) => ({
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
const input = {
  ...answers("background", "well", low),
  focusRing: focus(),
  caret: { color: text },
  selection: { color: color("#1f6679") },
  ...labels(),
};
const bar = (tone) => plainBox(tone);
const scroller = {
  scrollTrackX: bar(clear),
  scrollTrackY: bar(clear),
  ...Object.fromEntries(
    ["scrollThumbX", "scrollThumbY"].flatMap((thumb) => [
      [thumb, bar(color("#41626d"))],
      [`${thumb}:hovered`, bar(color("#6fa3b0"))],
      [`${thumb}:pressed`, bar(you)],
    ]),
  ),
};
const slab = (tone = glass, light = 0) => only(part("slab", tone, [0, light]));
// Something that is said on a panel: the rim has the light of who or what it is
// about. A mere warning is not a role, so it is strong white.
const said = (tone, light = strength.steady) =>
  only(part("tile", tone, [0, light]));
const toast = (tone) => {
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
const run = (tone) => only(part("run", tone, [0, 1]));
const places = only(part("run", glass));
// Rings are made of pieces too.
const dashes = [40, 0.74];
const ring = (tone) => ({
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
const thumb = (what) => face("block", 2, what);
const segment = control("block", high);

const looks = {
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
  "kit/gridHeader": only(bar(color("#12262e"))),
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
  "kit/quiet": { background: { color: color("#2b434c") } },
  "kit/rule": { background: { color: color("#4a7584") } },
  "kit/floatingSmall": only(part("block", glass, [low])),
  // An open list and its trigger share one sheet, and the paint tells them
  // apart. The kit clears the paint values of the trigger.
  "kit/floating": {
    background: part("slab", you),
    caret: { color: text },
    selection: { color: color("#1f6679") },
    ...labels(),
  },
};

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
};
/**
 * What the ground of a control shows, also after a `press`: the kind and front
 * that it always has, and its light and place. Nothing if it is no control.
 */
export function groundOf({ finish, press }) {
  const [kind, front, look = "rest"] = controls[finish] ?? [];
  if (!kind) return;
  const { light, place } = shows[press] ?? shows[look] ?? look;
  return { kind: kinds[kind], front, light, place };
}

// Finishes for the rectangles of a window or the Shell, which have no states.
// A profile holds a margin and the opacity.
const finishes = {
  ...Object.fromEntries(
    Object.entries(controls).map(([name, [kind, front, look = "rest"]]) => [
      name,
      { row: face(kind, front, shows[look] ?? look) },
    ]),
  ),
  // Over the finish of a ground: whose light is on it after a press.
  ...Object.fromEntries(
    results.map((name) => [
      name,
      {
        row: face("block", 0, shows[name]),
        profile: [0, 1, 0, shows[name].lost ? 1 : 0],
      },
    ]),
  ),
  cells: { row: part("cells", agent) },
  tip: { row: part("block", glass, [low]) },
  // A column of tiles for a value, the one that matters and a zero total.
  column: { row: part("mark", neutral) },
  highlight: { row: part("mark", agent) },
  emptyColumn: { row: part("mark", glass) },
  // Fills without an outline, so the page keeps a single border.
  header: { row: plainBox(color("#10252e")) },
  rail: { row: plainBox(color("#0d2029")) },
  page: { row: part("slab", glass) },
  dialog: { row: part("slab", glass) },
  logo: {
    row: { ...bare, color: color(palette.accent) },
    light: color(palette.amber),
    profile: [0, 1, kinds.logo, 0],
  },
};
export const finishNames = [
  ...Object.keys(finishes),
  "composerInput",
  "plain",
  "emptyInput",
  "mainButton",
];

// A look that paints a part starts it over, so nothing of the kit's own look
// shines through in any state. Only where the part sits is kept.
function restyle(contract, base, look = {}) {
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
        const { align_x } = rows.get(index) ?? {};
        rows.set(index, { part: index, ...(align_x && { align_x }) });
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
      rows.set(index, { ...rows.get(index), ...value, part: index });
    }
  }
  return { ...base, rows: [...rows.values()] };
}

// Native rows own the shape, edge, glow and every state. One paint shades
// all of them, so controls of any kind share a material and its parameters.
export function cyberTheme(contract) {
  const skin = cybertronSkin(contract);
  const background = contract.guiPaintPartIndex({ part: "background" });
  const paint = (scope) => ({
    source: assetRef(scope + "/cyber"),
    tint: you,
    light: you,
  });
  const shaded = (
    theme,
    { tint = you, light = you, profile = [0, 1, 0, 0] } = {},
  ) => ({
    ...theme,
    rows: theme.rows.map((row) =>
      row.part === background ? { paint: true, ...row } : row,
    ),
    paint: (scope) => ({
      ...paint(scope),
      tint,
      light,
      profile,
    }),
  });
  const themes = Object.fromEntries(
    Object.entries(skin.themes).map(([name, theme]) => {
      // The blocks of a choice stand apart like the tiles of the floor.
      const margin = looks[name] === segment ? 1 : 0;
      return [
        name,
        shaded(restyle(contract, theme, looks[name]), {
          profile: [margin, 1, name === "kit/floating" ? kinds.slab : 0, 0],
        }),
      ];
    }),
  );
  for (const [name, { row, ...values }] of Object.entries(finishes)) {
    // Both share one set of names, so a clash would restyle the kit's part.
    if (skin.kit[name]) throw Error(`The kit already has a "${name}" theme`);
    themes[name] = shaded(
      restyle(contract, { em: 16, rows: [] }, { background: row }),
      values,
    );
  }
  // The surrounding well already paints this field and the line around it.
  const open = bar(clear);
  const framed = { background: open, [`background:${states}`]: open };
  themes.composerInput = restyle(contract, themes.textInput, {
    ...framed,
    focusRing: { ...bar(clear), opacity: 0 },
  });
  // An example of what to type is not what has been typed.
  themes.emptyInput = restyle(contract, themes.textInput, labels(faint));
  // The kit calls it "button" and has no name for it.
  themes.mainButton = themes.button;
  // One box in whatever color its entity names.
  themes.plain = restyle(contract, { em: 16, rows: [] }, only(bar(text)));
  return {
    ...skin,
    tokens: {
      ...skin.tokens,
      page: color(palette.page),
      surface: color(palette.surface),
      accent: you,
      text,
      neutral,
      line: glass,
      amber: color(roles.waits.text),
      error: color(roles.failed.text),
      rowTint: color("#1f4a55"),
      partCut: 0,
      dialHousingScale: 0.7,
    },
    themes,
    plots: (scope) => ({
      paint: { ...paint(scope), profile: [0, 1, kinds.mark, 0] },
    }),
  };
}
