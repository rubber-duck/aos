// The figures that stand on the blocks of a graph and show what a node is. Each is
// one clear idea in as few pure shapes as it takes, and can be told by its outline
// alone, see docs/architecture/visual-language.md. A figure is still until its node
// is at work. Then the parts that would really move in such a thing do, see
// motion.ts.
//
// A figure stays inside of the space that @ipp/graph keeps free for it: five cells
// to each side, seven up, and four to the front and back.
import type { GraphBlock } from "@ipp/graph";
import { blockLip } from "../web/ground.mjs";
import { blockMesh } from "./diagram-mesh.ts";
import * as machines from "./models/machines.ts";
import * as media from "./models/media.ts";
import * as networks from "./models/networks.ts";
import * as people from "./models/people.ts";
import * as places from "./models/places.ts";
import * as safety from "./models/safety.ts";
import * as signs from "./models/signs.ts";
import * as storage from "./models/storage.ts";
import { cellOf, type Figures, Solid } from "./solid.ts";
import type { Vec3 } from "./types.ts";

export const models = {
  ...machines.models,
  ...networks.models,
  ...storage.models,
  ...people.models,
  ...media.models,
  ...signs.models,
  ...safety.models,
  ...places.models,
} satisfies Required<Figures>;

/** A block with the figure of its kind on top. */
export function figuredMesh([w, h, d]: Vec3, figure?: GraphBlock["figure"]) {
  const mesh = new Solid();
  mesh.at = [w / 2, h - blockLip, d / 2];
  mesh.scale = cellOf([w, h, d]);
  if (figure) models[figure.kind]?.(mesh);
  return blockMesh("box", w, h, d, mesh);
}
