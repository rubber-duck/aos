// Antigravity lists every effort of a model as a model of its own, such as
// gemini-4-neon-high. AOS shows the effort as a separate setting.
export const tiers = ["none", "low", "medium", "high", "xhigh", "max"];

export function splitModel(id: string) {
  const at = id.lastIndexOf("-");
  const effort = id.slice(at + 1);
  return at > 0 && tiers.includes(effort)
    ? { model: id.slice(0, at), effort }
    : { model: id, effort: "default" };
}
export const joinModel = (model: string, effort?: unknown) =>
  effort ? `${model}-${effort}` : model;
