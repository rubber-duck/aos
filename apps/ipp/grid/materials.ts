// The materials of the World, by name. Each draws one thing and has its own
// parameters, so no two of them share a number.
import { cubeGlass } from "./cube-glass.ts";
import { cubeGroundGlass } from "./cube-ground.ts";
import { diagramGlass, hologramGlass } from "./diagram-glass.ts";
import { floorGlass } from "./floor-glass.ts";
import { focusGlass, frameGlass } from "./focus.ts";
import { groundGlass } from "./ground-glass.ts";
import { linkGlass } from "./link-glass.ts";
import { lookGlass } from "./look-glass.ts";
import { markGlass } from "./mark-glass.ts";
import { restGlass } from "./rest-glass.ts";
import { spillGlass } from "./spill.ts";
import type {
  Contract,
  Material,
  ParameterType,
  Value,
  Values,
  World,
} from "./types.ts";
import { wayGlass } from "./way-glass.ts";

export const materials = {
  ground: groundGlass,
  floor: floorGlass,
  way: wayGlass,
  mark: markGlass,
  look: lookGlass,
  focus: focusGlass,
  frame: frameGlass,
  rest: restGlass,
  diagram: diagramGlass,
  hologram: hologramGlass,
  link: linkGlass,
  spill: spillGlass,
  cube: cubeGlass,
  hover: cubeGroundGlass,
} satisfies Record<string, Material>;
export type MaterialName = keyof typeof materials;
const named = Object.entries(materials) as [MaterialName, Material][];
const solid = new Set<MaterialName>(["floor", "diagram", "hover"]);
/** What only a graph needs. The World itself does not compile it. */
export const diagramMaterials: MaterialName[] = [
  "diagram",
  "hologram",
  "link",
  "frame",
  "spill",
];
const size = { f32: 1, vec2: 2, vec3: 3, vec4: 4 };
const zero = (type: ParameterType): Value =>
  type === "f32" ? 0 : Array(size[type]).fill(0);
const defaults: Record<string, Record<string, Value>> = Object.fromEntries(
  named.map(([name, { parameters }]) => [
    name,
    Object.fromEntries(
      Object.entries(parameters).map(([key, type]) => [key, zero(type)]),
    ),
  ]),
);
/** What a CustomMaterial of this kind is authored with. The rest is 0. */
export function authored(material: MaterialName, values: Values) {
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
export function typeOf(name: string): ParameterType {
  for (const [, { parameters }] of named)
    if (name in parameters) return parameters[name];
  throw Error(`No glass has a ${name}`);
}

const own = named
  .map(([name]) => name)
  .filter((name) => !["diagram", "hologram", "link", "spill"].includes(name));
/** Compiles the materials called `names` once. Returns the source of each. */
export async function createShaders(
  world: World,
  contract: Contract,
  names = own,
): Promise<Partial<Record<MaterialName, string>>> {
  const made = await Promise.all(
    names.map(async (name) => {
      const { parameters, fragment, vertex }: Material = materials[name];
      const definition = contract.encodeShaderDefinition({
        parameters,
        backends: { "glsl-es-300": { fragment, vertex } },
      });
      return [name, (await world.createAsset(13, definition.buffer)).source];
    }),
  );
  return Object.fromEntries(made);
}
