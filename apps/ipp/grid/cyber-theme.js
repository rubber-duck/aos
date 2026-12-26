import { assetRef } from "@ipp/react";
import { cybertronSkin } from "@ipp/react/gui-cybertron";
import { glassColor } from "@ipp/react/gui-glass";
import { palette } from "../web/cyber-glass.mjs";
import { kinds } from "./cyber-paint.js";

// The Cyber Glass look, built from the tiles of the floor. A button is a block
// that sinks when it is pressed, a field is a well, a row is a flat tile and a
// panel is a wall of tiles. All of them are dark and square, and light tells
// what is going on: cyan for what is chosen or has the focus, amber for what
// needs attention and red for errors.
const color = (value, alpha = 1) => [...glassColor(value).slice(0, 3), alpha];
const accent = color(palette.accent);
const amber = color(palette.amber);
const error = color(palette.error);
const text = color(palette.text);
const neutral = color(palette.neutral);
const faint = color("#7b959c");
const line = color(palette.line);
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
// `lit` is how much light a part holds, `front` the height of its front face
// and `sunk` how far its top is pressed down.
const part = (kind, tone, { lit = 0, front = 0, sunk = 0 } = {}) => ({
  ...bare,
  paint: true,
  color: tone,
  paint_data: [kinds[kind], front, lit, sunk],
  // Room for the front and the light around it.
  outset: kind === "cells" ? [0, 0] : [16, 16],
});
const plainBox = (tone, more) => ({
  ...bare,
  paint: false,
  color: tone,
  ...more,
});
const only = (row) => ({ background: row });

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
const focus = (front = 0, lit = 1) => part("focus", text, { front, lit });
const faces = (name, base, more) => {
  const [idle, over, down, off, on, onOver] = more;
  return {
    [name]: base,
    [`${name}:idle`]: idle,
    [`${name}:hovered`]: over,
    [`${name}:pressed`]: down,
    [`${name}:disabled`]: off,
    [`${name}:idle:checked`]: on,
    [`${name}:hovered:checked`]: onOver,
    [`${name}:pressed:checked`]: onOver,
    [`${name}:disabled:checked`]: { ...off, color: faint },
  };
};
// Blocks. A chosen one stays halfway down and lit. A disabled one is flat.
const blocks = (tone, front, lit = 0, kind = "block") => {
  const face = (light, sunk = 0) =>
    part(kind, tone, { lit: light, front, sunk });
  return faces("background", face(lit), [
    face(lit),
    face(lit + 0.3),
    face(1, front - 1),
    part(kind, faint, { front, sunk: front - 0.5 }),
    face(0.9, front / 2),
    face(1, front / 2),
  ]);
};
const button = (tone, { front = 4, lit = 0, label = text } = {}) => ({
  ...blocks(tone, front, lit),
  focusRing: focus(front),
  ...labels(label),
});
// A row of a list or menu shows only while it is active or chosen.
const option = (tone = accent, label = text) => {
  const row = (lit, alpha = 1) =>
    part("tile", [...tone.slice(0, 3), alpha], { lit });
  return {
    ...faces("background", row(0, 0), [
      row(0, 0),
      row(0.3),
      row(0.7),
      row(0, 0),
      row(0.85),
      row(1),
    ]),
    focusRing: focus(),
    ...labels(label),
  };
};
const wells = (front = 3) => {
  const well = (lit) => part("well", accent, { front, lit });
  return faces("background", well(0), [
    well(0),
    well(0.25),
    well(0.4),
    part("well", faint, { front: 1 }),
    well(0.6),
    well(0.8),
  ]);
};
const input = {
  ...wells(),
  // The well itself lights up around what is being typed.
  focusRing: focus(0, 0),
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
      [`${thumb}:pressed`, bar(accent)],
    ]),
  ),
};
const slab = (tone = accent, front = 0, lit = 0) =>
  only(part("slab", tone, { front, lit }));
const badge = (tone) => only(part("tile", tone, { lit: 0.35 }));
const alert = (tone) => only(part("tile", tone, { lit: 0.22 }));
const toast = (tone) => ({
  background: part("slab", tone, { front: 4, lit: 0.35 }),
  "background:hovered": part("slab", tone, { front: 4, lit: 0.6 }),
  "background:pressed": part("slab", tone, { front: 4, lit: 0.6 }),
});
const cells = (tone, lit = 1) => only(part("cells", tone, { lit }));
// Rings are made of pieces too.
const dashes = [40, 0.74];
const ring = (tone) => ({
  background: {
    color: tone,
    paint_data: [kinds.ring, 0, 0, 0],
    arc_dashes: dashes,
  },
});
const small = { front: 3 };
const thumb = (tone, lit) => part("block", tone, { front: 2, lit });
const segment = button(accent);

const looks = {
  button: button(accent, { lit: 0.5 }),
  "kit/secondary": button(accent),
  "kit/amber": button(error, { lit: 0.12, label: error }),
  "kit/secondarySmall": button(accent, small),
  "kit/secondarySmallAmber": button(error, { ...small, label: error }),
  "kit/secondaryIcon": button(accent),
  "kit/secondaryIconAmber": button(error, { label: error }),
  "kit/dockedIcon": option(),
  "kit/dockedIconAmber": option(error, error),
  textInput: input,
  "kit/cellEditor": input,
  "kit/selectTrigger": input,
  checkbox: {
    ...wells(2),
    ...faces("icon", { color: accent, border_width: 2.5 }, [
      { color: accent },
      { color: accent },
      { color: accent },
      { color: faint },
      { color: accent },
      { color: text },
    ]),
    ...labels(),
    focusRing: focus(),
  },
  switch: {
    ...wells(),
    icon: thumb(neutral, 0.3),
    // IPP shows the thumb of a switch that is off only if it has its own row.
    "icon:idle:unchecked": thumb(neutral, 0.3),
    "icon:hovered:unchecked": thumb(neutral, 0.5),
    "icon:pressed:unchecked": thumb(neutral, 0.7),
    "icon:disabled:unchecked": thumb(faint, 0),
    [`icon:${live}:checked`]: thumb(accent, 1),
    "icon:disabled:checked": thumb(faint, 0.3),
    ...labels(),
    focusRing: focus(),
  },
  slider: {
    background: part("cells", line),
    "background:disabled": part("cells", line),
    fill: part("cells", accent),
    "fill:disabled": part("cells", faint),
    icon: part("block", accent, { front: 4, lit: 0.6 }),
    "icon:hovered": part("block", accent, { front: 4, lit: 0.9 }),
    "icon:pressed": part("block", accent, { front: 4, lit: 1, sunk: 2 }),
    "icon:disabled": part("block", faint, { front: 4, sunk: 3 }),
    focusRing: focus(4),
  },
  dial: {
    background: {
      ...bare,
      paint: false,
      color: color(palette.deck),
      border_color: line,
      border_width: 1.25,
      corner_radius: [512, 512],
    },
    "background:hovered": { border_color: color("#7ba4af"), glow_intensity: 0 },
    "background:pressed": { border_color: accent, glow_intensity: 0 },
    ticks: { color: line, border_width: 3, arc_dashes: [24, 0.06] },
    track: { color: line, border_width: 3.5, arc_dashes: dashes },
    fill: { color: accent, border_width: 3.5, arc_dashes: dashes },
    icon: { color: text, border_width: 2 },
    focusRing: {
      ...bare,
      color: text,
      border_color: text,
      border_width: 1.5,
      corner_radius: [512, 512],
    },
  },
  scroll: { ...only(part("well", accent, { front: 3 })), ...scroller },
  "kit/gridBody": { background: bar(clear), ...scroller },
  "kit/container": slab(),
  "kit/containerUnlit": slab(neutral),
  "kit/frame": only(part("well", accent, { front: 3 })),
  "kit/segmentFirst": segment,
  "kit/segment": segment,
  "kit/segmentLast": segment,
  "kit/segmentOnly": segment,
  "kit/tabRail": {
    background: {
      paint: false,
      gradient_color1: line,
      gradient_color0: clear,
    },
  },
  "kit/tab": {
    ...option(),
    [`background:${states}:checked`]: part("tab", accent),
  },
  "kit/radio": {
    ...faces("background", part("diamond", accent), [
      part("diamond", accent),
      part("diamond", accent, { lit: 0.25 }),
      part("diamond", accent, { lit: 0.5 }),
      part("diamond", faint),
      part("diamond", accent, { lit: 1 }),
      part("diamond", accent, { lit: 1 }),
    ]),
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
  "kit/menuRow": option(),
  "kit/menuRowAmber": option(error, error),
  "kit/optionCheckRow": {
    ...option(),
    [`background:${states}:checked`]: undefined,
    [`icon:${live}:checked`]: { color: accent },
    "icon:disabled:checked": { color: faint },
  },
  "kit/selectChevron": { background: { color: accent } },
  "kit/selectChevronOpen": { background: { color: accent } },
  "kit/selectChevronDisabled": { background: { color: faint } },
  "kit/gridFrame": only(
    plainBox(clear, { border_color: line, border_width: 1.25 }),
  ),
  "kit/gridHeader": only(bar(color("#12262e"))),
  "kit/gridRow": option(),
  "kit/cellFocus": only(
    plainBox(clear, { border_color: text, border_width: 1.5 }),
  ),
  "kit/progressFrame": cells(line, 0),
  "kit/valueAccent": cells(accent),
  "kit/valueNeutral": cells(faint),
  "kit/valueAmber": cells(amber),
  "kit/valueError": cells(error),
  "kit/check": { background: { color: accent } },
  "kit/checkLit": { background: { color: accent } },
  "kit/arcTrack": ring(line),
  "kit/arcAccent": ring(accent),
  "kit/arcError": ring(error),
  "kit/badgeAccent": badge(accent),
  "kit/badgeNeutral": badge(neutral),
  "kit/badgeAmber": badge(amber),
  "kit/badgeError": badge(error),
  "kit/markerLit": only(bar(accent)),
  "kit/markerUnlit": only(
    plainBox(clear, { border_color: faint, border_width: 1.25 }),
  ),
  "kit/alertInformation": alert(accent),
  "kit/alertWarning": alert(amber),
  "kit/alertError": alert(error),
  "kit/toastAccent": toast(accent),
  "kit/toastAmber": toast(amber),
  "kit/toastError": toast(error),
  "kit/expanderHeader": button(accent),
  "kit/stepperStep": button(accent, small),
  "kit/stepperComplete": button(accent, { ...small, lit: 0.6 }),
  "kit/stepperConnector": { background: { color: line } },
  "kit/stepperConnectorComplete": { background: { color: accent } },
  "kit/division": { background: { color: line } },
  "kit/quiet": { background: { color: color("#2b434c") } },
  "kit/rule": { background: { color: color("#4a7584") } },
  "kit/floatingSmall": only(part("block", accent, { front: 3 })),
  // An open list and its trigger share one sheet, and the paint tells them
  // apart. The kit clears the paint values of the trigger.
  "kit/floating": {
    background: part("slab", accent, { front: 4, lit: 0.2 }),
    caret: { color: text },
    selection: { color: color("#1f6679") },
    ...labels(),
  },
};

// Finishes for the rectangles of a window or the Shell, which have no states.
// A profile holds a margin and the opacity.
const finishes = {
  key: { row: part("block", accent, { front: 4 }) },
  selected: { row: part("block", accent, { front: 4, lit: 0.8, sunk: 2 }) },
  primary: { row: part("block", accent, { front: 4, lit: 0.8 }) },
  tip: { row: part("block", accent, { front: 3, lit: 0.1 }) },
  row: { row: part("tile", accent) },
  current: { row: part("tile", accent, { lit: 0.85 }) },
  attention: { row: part("tile", amber, { lit: 0.28 }) },
  field: { row: part("well", accent, { front: 3 }) },
  openTab: { row: part("tab", accent) },
  track: { row: part("cells", line) },
  // The light that hops along a run, brightest at its head.
  glint: { row: part("cells", text, { sunk: 1 }) },
  knob: { row: part("block", accent, { front: 4, lit: 0.6 }) },
  // A column of tiles for a value, the one that matters and a zero total.
  column: { row: { ...part("mark", accent), outset: [0, 0] } },
  highlight: { row: { ...part("mark", amber), outset: [0, 0] } },
  emptyColumn: { row: { ...part("mark", line), outset: [0, 0] } },
  // Fills without an outline, so the page keeps a single border.
  header: { row: plainBox(color("#10252e")) },
  rail: { row: plainBox(color("#0d2029")) },
  page: { row: part("slab", accent, { lit: 0.45 }) },
  dialog: { row: part("slab", accent, { front: 5, lit: 0.2 }) },
  sheet: { row: part("slab", accent, { front: 4 }) },
  composer: { row: part("well", accent, { front: 4 }) },
  send: { row: part("block", accent, { front: 4, lit: 0.6 }) },
  logo: {
    row: { ...bare, color: accent },
    light: amber,
    profile: [0, 1, kinds.logo],
  },
};
export const finishNames = [
  ...Object.keys(finishes),
  "composerInput",
  "fieldInput",
  "solid",
  "flat",
  "flatRow",
  "plain",
  "emptyInput",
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
  const glass = (scope) => ({
    source: assetRef(scope + "/cyber"),
    tint: accent,
    light: accent,
  });
  const shaded = (
    theme,
    { tint = accent, light = accent, profile = [0, 1, 0] } = {},
  ) => ({
    ...theme,
    rows: theme.rows.map((row) =>
      row.part === background ? { paint: true, ...row } : row,
    ),
    paint: (scope) => ({
      ...glass(scope),
      tint,
      light,
      profile: [...profile, 0],
    }),
  });
  const themes = Object.fromEntries(
    Object.entries(skin.themes).map(([name, theme]) => {
      // The blocks of a choice stand apart like the tiles of the floor.
      const margin = looks[name] === segment ? 1 : 0;
      return [
        name,
        shaded(restyle(contract, theme, looks[name]), {
          profile: [margin, 1, name === "kit/floating" ? kinds.slab : 0],
        }),
      ];
    }),
  );
  for (const [name, { row, ...paint }] of Object.entries(finishes)) {
    // Both share one set of names, so a clash would restyle the kit's part.
    if (skin.kit[name]) throw Error(`The kit already has a "${name}" theme`);
    themes[name] = shaded(
      restyle(contract, { em: 16, rows: [] }, { background: row }),
      paint,
    );
  }
  // The surrounding well already paints this field.
  const open = bar(clear);
  const framed = { background: open, [`background:${states}`]: open };
  // A World's field shows its focus, as the kit's own inputs do.
  themes.fieldInput = restyle(contract, themes.textInput, framed);
  themes.composerInput = restyle(contract, themes.textInput, {
    ...framed,
    focusRing: { ...bar(clear), opacity: 0 },
  });
  // An example of what to type is not what has been typed.
  themes.emptyInput = restyle(contract, themes.textInput, labels(faint));
  // Dense pages such as Access control. The one thing to do next is a block of
  // light, and rows and tabs are flat and show only what is chosen.
  const bright = (tone, sunk) =>
    part("block", tone, { lit: 2, front: 4, sunk });
  themes.solid = shaded(
    restyle(contract, skin.themes.button, {
      ...faces("background", bright(accent), [
        bright(accent),
        bright(color("#a3f7ff")),
        bright(color("#a3f7ff"), 3),
        part("block", faint, { front: 4 }),
        bright(accent),
        bright(accent),
      ]),
      focusRing: focus(4),
    }),
  );
  const flat = (on) => {
    const face = (tone) => ({ ...bar(tone), outset: [0, 0] });
    const [rest, over, down] = [0, 0.008, 0.02].map((alpha) =>
      face([...neutral.slice(0, 3), alpha]),
    );
    return restyle(contract, themes["kit/menuRow"], {
      ...faces("background", rest, [
        rest,
        over,
        down,
        rest,
        on ? face(on) : rest,
        on ? face(on) : over,
      ]),
      "background:disabled:checked": on ? face(on) : rest,
    });
  };
  themes.flat = flat();
  themes.flatRow = flat(color(palette.focus));
  // One box in whatever color its entity names.
  themes.plain = restyle(contract, { em: 16, rows: [] }, only(bar(text)));
  return {
    ...skin,
    tokens: {
      ...skin.tokens,
      page: color(palette.page),
      surface: color(palette.surface),
      accent,
      text,
      neutral,
      line,
      amber,
      error,
      rowTint: color("#1f4a55"),
      partCut: 0,
      dialHousingScale: 0.7,
    },
    themes,
    plots: (scope) => ({
      paint: { ...glass(scope), profile: [0, 1, kinds.mark, 0] },
    }),
  };
}
