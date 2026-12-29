// Cyber Glass. Keep authoring colors in sRGB for the shell, actor API and
// browser input. IPP decodes them to linear channels at the paint boundary.
// Bloom gain in scene-linear light. Shell paints are composed after this camera.
export const cameraEffects = Object.freeze({ bloom: 0.62 });
export const palette = Object.freeze({
  page: "#06131a",
  surface: "#0c2028",
  text: "#f1f8f6",
  neutral: "#bed1d3",
  accent: "#74f1fb",
  online: "#3de4ae",
  copper: "#ff9457",
  brass: "#231f15",
  focus: "#124049",
  amber: "#ffd288",
  line: "#36505a",
  error: "#ff8e86",
  ground: "#020c12",
  deck: "#091823",
  veil: "#010811",
});
// The light of a floor that shows the state of its application. Stronger than
// the colors for text, because it shines through dark glass.
export const signals = Object.freeze({
  busy: "#f1f8f6",
  attention: "#ffc52e",
  error: "#ff4436",
  done: "#2ee89a",
});
// The face and the rim of each kind of tile, for pages that CSS draws. They
// match what the skin of the Shell and of windows paints with light: everything
// is glass, the main button has a stronger rim, and cyan is the user's.
export const plates = Object.freeze({
  panel: ["#08161f", "#3f767d"],
  plate: ["#152b34", "#46666b"],
  main: ["#152b34", "#a9c3c6"],
  hover: ["#19343e", "#74f1fb"],
  chosen: ["#1f5962", "#74f1fb"],
  field: ["#07161c", "#36494d"],
});
