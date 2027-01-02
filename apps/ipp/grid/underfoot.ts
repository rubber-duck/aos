// Light that lies on the ground is behind every panel that it crosses in the
// picture. But IPP draws what can be seen through from the farthest to the
// nearest, and asks only how far away the origin of an entity is. A long line
// would so shine through a panel that stands closer than most of it. That is
// why such light has its origin far below, and its mesh is as much higher.
import { groundKinds } from "./ground-glass.ts";
import type { MaterialName } from "./materials.ts";
import type { Value } from "./types.ts";

// The line around the focus is drawn after the others.
const depths: Partial<Record<MaterialName, number>> = {
  way: 2048,
  focus: 1024,
};
/** How far below the origin of a part is, in cells. Most stand where they are. */
export const depthOf = (glass?: MaterialName, kind?: Value) =>
  (glass && depths[glass]) ??
  (glass === "ground" && kind === groundKinds.around ? 2048 : 0);

/** The same mesh, `by` cells higher. */
export function lifted(bytes: Uint8Array<ArrayBuffer>, by: number) {
  if (!by) return bytes;
  const copy = bytes.slice();
  const view = new DataView(copy.buffer);
  // Each vertex has six numbers, and the second one is its height.
  const count = view.getUint32(8, true);
  for (let i = 0; i < count; i++) {
    const at = 16 + 24 * i + 4;
    view.setFloat32(at, view.getFloat32(at, true) + by, true);
  }
  return copy;
}
