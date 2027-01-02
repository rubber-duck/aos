import { scheme, schemes } from "./schemes.mjs";

// Cyber Glass. Keep authoring colors in sRGB for the shell, actor API and
// browser input. IPP decodes them to linear channels at the paint boundary.
// Bloom gain in scene-linear light. Shell paints are composed after this camera.
export const cameraEffects = Object.freeze({ bloom: 0.62, night: 1.75 });
// Whose light it is, in letters. White is yours, gold an agent's, and blue is
// what waits for you.
const waits = "#9cc6ff";
export const palette = Object.freeze({
  page: "#06131a",
  surface: "#0c2028",
  text: "#f1f8f6",
  neutral: "#bed1d3",
  accent: "#ffffff",
  agent: "#e0b94f",
  waits,
  online: "#3de4ae",
  // Where the glass itself catches light.
  cold: "#74f1fb",
  copper: "#c8961c",
  brass: "#231f15",
  focus: "#124049",
  // What waits for you had this color once, and applications know it by it.
  amber: waits,
  line: "#36505a",
  error: "#ff8e86",
  ground: "#020c12",
  deck: "#091823",
  veil: "#010811",
});
// The light of a floor that shows the state of its application. Stronger than
// the colors for text, because it shines through dark glass.
export const signals = Object.freeze({
  busy: "#d6a021",
  attention: "#3f86ff",
  error: "#ff3d45",
  done: "#2ee89a",
});
// Single tones of panels and controls that are nobody's light.
export const tones = Object.freeze({
  faint: "#7b959c",
  selection: "#1f6679",
  thumb: "#41626d",
  thumbOver: "#6fa3b0",
  quiet: "#2b434c",
  rule: "#4a7584",
  tint: "#1f4a55",
  header: "#10252e",
  rail: "#0d2029",
  grid: "#12262e",
  bar: "#0c1d26",
  list: "#07131b",
  edge: "#2a4f54",
  hole: "#03090c",
});
// The face and the rim of each kind of tile, for pages that CSS draws. They
// match what the skin of the Shell and of windows paints with light: everything
// is glass, the main button has a stronger rim, and white is the user's.
export const plates = Object.freeze({
  panel: ["#08161f", "#3f767d"],
  plate: ["#152b34", "#46666b"],
  main: ["#152b34", "#a9c3c6"],
  hover: ["#19343e", "#ffffff"],
  chosen: ["#3a545c", "#ffffff"],
  field: ["#07161c", "#36494d"],
});

// The lights of the neon look: purer, and the same in all of its schemes.
const lights = {
  agent: "#e0b94f",
  waits: "#96c4ff",
  amber: "#96c4ff",
  online: "#74ffc0",
  copper: "#c8961c",
  error: "#ff8f9a",
};
// Its glass is that of the scheme.
const own = schemes[scheme];
const night = { ...own, palette: { ...own.palette, ...lights } };
const day = { palette, tones, plates };
/** The colors of a look by their names. */
export const colorsOf = (neon) => (neon ? neonColors : day);
const neonColors = Object.fromEntries(
  Object.entries(day).map(([group, colors]) => [
    group,
    { ...colors, ...night[group] },
  ]),
);
/**
 * How much is left of a color that says nothing urgent while the beacon is on,
 * in linear light: enough to read text by.
 */
export const hushed = 0.34;
/** The colors by name that keep their light then: what works, waits or failed. */
export const beacons = new Set(["agent", "waits", "amber", "error", "accent"]);
/** What the editor writes code with: this is the scheme's, and changes are ours. */
const written = {
  ...own.code,
  "#14343b": "#153226",
  "#2c2029": "#38122a",
  "#1f5a63": "#1f6a48",
  "#523440": "#74234e",
  "#4f8f99": "#3fb583",
  "#8f5d70": "#c0527f",
};
/** Every color of the plain look with the one that it has at night. */
const nights = new Map([
  ...Object.entries(day).flatMap(([group, colors]) =>
    Object.entries(colors).flatMap(([name, color]) => {
      const other = [neonColors[group][name]].flat();
      return [color].flat().map((one, i) => [one, other[i]]);
    }),
  ),
  ...Object.entries(written),
]);
/** A color of the plain look as it is at night. Others stay as they are. */
export const atNight = (color) => nights.get(color) ?? color;
