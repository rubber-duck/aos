// The figures that stand on the blocks of a graph and show what a node is. Each is
// one clear idea in as few pure shapes as it takes, and can be told by its outline
// alone, see docs/architecture/visual-language.md. A figure is still until its node
// is at work. Then the parts that would really move in such a thing do, see
// motion.js.
//
// A figure stays inside of the space that @ipp/graph keeps free for it: five cells
// to each side, seven up, and four to the front and back.
import { blockLip } from "../web/ground.mjs";
import { blockMesh } from "./diagram-mesh.js";
import * as machines from "./models/machines.js";
import * as media from "./models/media.js";
import * as networks from "./models/networks.js";
import * as people from "./models/people.js";
import * as places from "./models/places.js";
import * as safety from "./models/safety.js";
import * as signs from "./models/signs.js";
import * as storage from "./models/storage.js";
import { cellOf, Solid } from "./solid.js";

export const models = {
  ...machines.models,
  ...networks.models,
  ...storage.models,
  ...people.models,
  ...media.models,
  ...signs.models,
  ...safety.models,
  ...places.models,
};

/** A block with the figure of its kind on top. */
export function figuredMesh([w, h, d], figure) {
  const mesh = new Solid();
  mesh.at = [w / 2, h - blockLip, d / 2];
  mesh.scale = cellOf([w, h, d]);
  models[figure?.kind]?.(mesh);
  return blockMesh("box", w, h, d, mesh);
}
