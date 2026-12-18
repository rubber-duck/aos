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
