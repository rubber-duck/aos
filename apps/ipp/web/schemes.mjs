// The color schemes of the neon look. Each says what the glass of AOS looks like
// when nobody lights it: panels, controls, text, code, models at rest, the ground
// and the sign-in page. Whose light is whose is the same in all of them, see
// language.mjs and the lights in cyber-glass.mjs.
//
// For another scheme, add one here with the same names. `usual` is the one that
// everybody gets. The user picks another one in the Shell, and `?scheme=purple`
// in the address asks for one.
import { remembered } from "./remembered.mjs";

export const usual = "teal";

export const schemes = Object.freeze({
  // Deep water: between green and blue, and calm.
  teal: {
    title: "Teal",
    palette: {
      page: "#030c0f",
      surface: "#07171c",
      text: "#edf6f8",
      neutral: "#a5c0c6",
      // A tube that is off, models without a state and links at rest.
      cold: "#45b0cc",
      brass: "#102024",
      focus: "#143037",
      line: "#204e58",
      ground: "#02080a",
      deck: "#051317",
      veil: "#010507",
    },
    tones: {
      faint: "#6f898f",
      selection: "#12505c",
      thumb: "#234f59",
      thumbOver: "#5294a1",
      quiet: "#18343b",
      rule: "#2f6e7b",
      tint: "#0e3139",
      header: "#081d23",
      rail: "#051419",
      grid: "#081d23",
      bar: "#07171c",
      list: "#030d10",
      edge: "#12434d",
      hole: "#010405",
    },
    plates: {
      panel: ["#041015", "#2d8797"],
      plate: ["#091e24", "#265b66"],
      main: ["#09262e", "#4bafc3"],
      hover: ["#0f2b32", "#ffffff"],
      chosen: ["#24424a", "#ffffff"],
      field: ["#02080a", "#204e58"],
    },
    // The colors of the plain look that the editor writes code with.
    code: {
      "#6f8d95": "#5f848c",
      "#c3b5e2": "#ffd7a3",
      "#e0b3c9": "#f0aecb",
      "#8db4ea": "#82b6ea",
      "#a9d0d8": "#8fdcf0",
      "#c9dadc": "#c5dbe0",
      "#93a9af": "#7899a1",
    },
  },
  // Smoked violet glass, the night over a city.
  purple: {
    title: "Purple",
    palette: {
      page: "#0a0614",
      surface: "#150c26",
      text: "#f4f0ff",
      neutral: "#bdb0dc",
      cold: "#9d61ff",
      brass: "#241528",
      focus: "#2c2146",
      line: "#4a3878",
      ground: "#07030f",
      deck: "#110a1f",
      veil: "#05020b",
    },
    tones: {
      faint: "#85799f",
      selection: "#4b3590",
      thumb: "#4b3a78",
      thumbOver: "#8d74cf",
      quiet: "#33264f",
      rule: "#6a52a6",
      tint: "#2f2150",
      header: "#1a1030",
      rail: "#120a22",
      grid: "#1a1030",
      bar: "#150c26",
      list: "#0b0616",
      edge: "#3d2a70",
      hole: "#030107",
    },
    plates: {
      panel: ["#0e081b", "#7c4fd6"],
      plate: ["#1b1131", "#57418c"],
      main: ["#22143f", "#a878ff"],
      hover: ["#281b45", "#ffffff"],
      chosen: ["#3b2f5c", "#ffffff"],
      field: ["#07040f", "#4a3878"],
    },
    code: {
      "#6f8d95": "#7d70a8",
      "#c3b5e2": "#ffd7a3",
      "#e0b3c9": "#ff9ad0",
      "#8db4ea": "#b79bff",
      "#a9d0d8": "#8fdcf0",
      "#c9dadc": "#d9cff2",
      "#93a9af": "#9487bd",
    },
  },
});

// A page knows from its address or from the last time which one it has, and tells
// each worker before that loads anything. It stays the same for as long as the
// page is open.
const asked =
  globalThis.aosScheme ??
  new URLSearchParams(globalThis.location?.search ?? "").get("scheme") ??
  remembered().scheme;
export const scheme = Object.hasOwn(schemes, asked) ? asked : usual;

/** The custom properties of CSS with the colors of a scheme. */
export const properties = ({ palette, tones, plates }) =>
  Object.fromEntries([
    ...Object.entries({ ...palette, ...tones }).map(([name, color]) => [
      `--${name}`,
      color,
    ]),
    ...Object.entries(plates).flatMap(([name, [fill, edge]]) => [
      [`--${name}`, fill],
      [`--${name}-edge`, edge],
    ]),
  ]);

/** All schemes as CSS, for pages that have no script yet when they show. */
export const schemesCss = () =>
  Object.entries(schemes)
    .map(([name, colors]) => {
      const lines = Object.entries(properties(colors)).map(
        ([key, value]) => `  ${key}: ${value};\n`,
      );
      const own = `:root[data-scheme="${name}"]`;
      return `${name === usual ? `:root,\n${own}` : own} {\n${lines.join("")}}\n`;
    })
    .join("");
