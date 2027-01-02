// What everything in the World shares. The data of an Area, a signal or a
// setting comes from the actors, so its type is in ../world.
import type * as sdk from "@ipp/sdk";
import type { Area as WorldArea } from "../world/world-manager";
import type { MaterialName } from "./materials.ts";

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];
export type Vec4 = [number, number, number, number];

/** The SDK of the renderer that runs this. An application hands in its own. */
export type Contract = typeof sdk;
export type World = sdk.IppClient;
export type Host = sdk.IppHostClient;

/** What every part of the World needs to be drawn. */
export type Services = {
  contract: Contract;
  /** The user wants no motion. */
  reduced: boolean;
  /** The source of each material, see `createShaders`. */
  shaders: Partial<Record<MaterialName, string>>;
  /** How dark it is because the connection is lost, see `useLost`. */
  lost?: number;
};

export type ParameterType = "f32" | "vec2" | "vec3" | "vec4";
export type Parameters = Readonly<Record<string, ParameterType>>;
/** What one draws with. Its shaders read each parameter as "p_" and its name. */
export type Material = {
  parameters: Parameters;
  vertex?: string;
  fragment: string;
};
/** A parameter of a material. */
export type Value = number | readonly number[];
/** Parameters of a material by name. Without a value one is 0. */
export type Values = { [name: string]: Value | undefined };

/** A floor, in cells. `elevation` is its upper side. */
export type Floor = Pick<
  WorldArea,
  "id" | "x" | "z" | "width" | "depth" | "elevation"
>;
export type Rect = Pick<Floor, "x" | "z" | "width" | "depth">;
export type Size = Pick<Floor, "width" | "depth">;
/** A box. Its corner is the low one on every axis. */
export type Box = { at: Vec3; size: Vec3 };
export type Edge = "front" | "right" | "back" | "left";
