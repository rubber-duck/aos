// The materials of the World, by name. Each draws one thing and has its own
// parameters, so no two of them share a number.
import { diagramGlass } from "./diagram-glass.js";
import { floorGlass } from "./floor-glass.js";
import { focusGlass, frameGlass } from "./focus.js";
import { groundGlass } from "./ground-glass.js";
import { linkGlass } from "./link-glass.js";
import { lookGlass } from "./look-glass.js";
import { markGlass } from "./mark-glass.js";
import { restGlass } from "./rest-glass.js";
import { voiceGlass } from "./voice-glass.js";
import { wayGlass } from "./way-glass.js";

export const materials = {
  ground: groundGlass,
  floor: floorGlass,
  way: wayGlass,
  mark: markGlass,
  voice: voiceGlass,
  look: lookGlass,
  focus: focusGlass,
  frame: frameGlass,
  rest: restGlass,
  diagram: diagramGlass,
  link: linkGlass,
};
const solid = new Set(["floor", "voice", "diagram"]);
/** What only a graph needs. The World itself does not compile it. */
export const diagramMaterials = ["diagram", "link", "frame"];
const size = { f32: 1, vec2: 2, vec3: 3, vec4: 4 };
const zero = (type) => (type === "f32" ? 0 : Array(size[type]).fill(0));
const defaults = Object.fromEntries(
  Object.entries(materials).map(([name, { parameters }]) => [
    name,
    Object.fromEntries(
      Object.entries(parameters).map(([key, type]) => [key, zero(type)]),
    ),
  ]),
);
/** What a CustomMaterial of this kind is authored with. The rest is 0. */
export function authored(material, values) {
  const known = defaults[material];
  for (const name in values)
    if (!(name in known)) throw Error(`${material} glass has no ${name}`);
  return {
    // The ground, blocks and floors hide what is behind them.
    alpha_mode:
      solid.has(material) ||
      ((material === "ground" || material === "rest") && !values.kind)
        ? 0
        : 2,
    ...known,
    ...values,
  };
}
/** The type of the parameter `name`, which is the same in every material. */
export function typeOf(name) {
  for (const { parameters } of Object.values(materials))
    if (name in parameters) return parameters[name];
  throw Error(`No glass has a ${name}`);
}

const own = Object.keys(materials).filter(
  (name) => name !== "diagram" && name !== "link",
);
/** Compiles the materials called `names` once. Returns the source of each. */
export async function createShaders(world, contract, names = own) {
  const made = await Promise.all(
    names.map(async (name) => {
      const { parameters, fragment, vertex } = materials[name];
      const definition = contract.encodeShaderDefinition({
        parameters,
        backends: { "glsl-es-300": { fragment, vertex } },
      });
      return [name, (await world.createAsset(13, definition.buffer)).source];
    }),
  );
  return Object.fromEntries(made);
}
