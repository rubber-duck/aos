// The parts that everything in the World is made of: a mesh from the grid with
// one of the materials.
import { useMemo } from "react";
import {
  Asset,
  assetRef,
  CustomMaterial,
  Entity,
  EntityLink,
  MeshInstance,
  Transform,
  type TransformProps,
} from "@ipp/react";
import { geometry } from "grid-wasm";
import { palette } from "../web/cyber-glass.mjs";
import { roles } from "../web/language.mjs";
import { floorReach, groundKinds } from "./ground-glass.ts";
import { authored, type MaterialName } from "./materials.ts";
import { restKinds } from "./rest-glass.ts";
import { linearColor, type Role } from "./shade.ts";
import type { Box, Edge, Services, Values, Vec3 } from "./types.ts";
import { depthOf, lifted } from "./underfoot.ts";

/** What src/lib.rs can make a mesh of. */
export type Shape =
  | { shape: "block" | "tiles" | "pane"; bounds: Box }
  | { shape: "plane"; at: Vec3; width: number; depth: number }
  | { shape: "support"; bounds: Box; below: number }
  | { shape: "drop"; port: { on: Box; edge: Edge; offset: number } };
/** The material of a part, and what all of its kind need. */
type Lit = { services: Pick<Services, "shaders">; glass: MaterialName };
/** Everything else a part gets is a parameter of its material. */
export type Parameters = { [name: string]: unknown };

const identity = (bytes: Uint8Array<ArrayBuffer>) => bytes;
/** The light of a role from web/language.mjs, for a material. */
export const light = Object.fromEntries(
  Object.entries(roles).map(([role, tone]) => [role, linearColor(tone.light)]),
) as Record<Role, Vec3>;
/** What glass has that is nobody's. */
export const cold = linearColor(palette.cold);

// The Rust result includes the snapped transform. Never apply the unsnapped
// author coordinates to an IPP entity, even transiently during a React update.
function compile(spec: string) {
  const part = geometry(spec);
  try {
    return {
      data: part.bytes(),
      center: Array.from(part.center()) as Vec3,
      size: Array.from(part.size()) as Vec3,
    };
  } finally {
    part.free();
  }
}
const unit: Box = { at: [0, 0, 0], size: [1, 1, 1] };
const unitBlock: Shape = { shape: "block", bounds: unit };
/**
 * A `shape` of one unit that many parts can share. Each scales it. All of them
 * have the same `glass`, if it matters.
 */
export function BlockAsset({
  id,
  shape = unitBlock,
  glass,
}: {
  id: string;
  shape?: Shape;
  glass?: MaterialName;
}) {
  const source = JSON.stringify(shape);
  const data = useMemo(
    () => lifted(compile(source).data, depthOf(glass)),
    [source, glass],
  );
  return <Asset id={id} data={data} encode={identity} kind={1} />;
}

/**
 * One entity with the material `glass`. With `parent` its `place` is on that
 * entity and moves with it. The other props are the parameters.
 */
export function Glass({
  id,
  parent,
  services,
  glass,
  mesh,
  place = {},
  ...values
}: Lit & {
  id: string;
  parent?: string;
  mesh: string;
  place?: TransformProps;
} & Parameters) {
  return (
    <Entity id={id}>
      {parent && <EntityLink parent={parent} />}
      <Transform {...place} />
      <MeshInstance source={assetRef(mesh)} />
      <CustomMaterial
        source={services.shaders[glass]}
        {...authored(glass, values as Values)}
      />
    </Entity>
  );
}
type PartProps = Lit & {
  id: string;
  parent?: string;
  shape: Shape;
  blockAsset?: string;
  shift?: { x?: number; z?: number };
  kind?: number;
} & Parameters;
/**
 * A part of the grid. With `blockAsset` it shares that mesh and scales it. A
 * `shift` along X or Z takes it off the grid.
 */
export function Part({
  id,
  shape,
  blockAsset,
  glass,
  shift,
  ...props
}: PartProps) {
  const source = JSON.stringify(shape);
  const {
    data,
    center: [x, y, z],
    size,
  } = useMemo(() => compile(source), [source]);
  const deep = depthOf(glass, props.kind);
  const own = useMemo(() => lifted(data, deep), [data, deep]);
  const mesh = blockAsset ?? `mesh-${id}`;
  // A flat shape keeps its scale across.
  const [sx, sy, sz] = size.map((n) => n || 1);
  return (
    <>
      {!blockAsset && <Asset id={mesh} data={own} encode={identity} kind={1} />}
      <Glass
        {...props}
        dimensions={size}
        id={id}
        glass={glass}
        mesh={mesh}
        place={{
          x: x + (shift?.x ?? 0),
          y: y - deep * (blockAsset ? sy : 1),
          z: z + (shift?.z ?? 0),
          ...(blockAsset && { sx, sy, sz }),
        }}
      />
    </>
  );
}

/**
 * A floor of tiles with the light it sheds and, if it is raised, what it stands
 * on. `floor` are the parameters of its tiles alone, and all parts have the
 * other props in common.
 */
export function GridArea({
  id,
  at,
  size,
  floor,
  tint,
  sheds,
  ...shared
}: Box & {
  id: string;
  services: Lit["services"];
  tint: Vec3;
  floor?: Parameters;
  sheds?: Parameters;
} & Parameters) {
  const raised = at[1] > 0;
  return (
    <>
      <Part
        {...shared}
        {...floor}
        id={id}
        tint={tint}
        glass="floor"
        shape={{ shape: "tiles", bounds: { at, size } }}
      />
      <Part
        {...shared}
        id={`${id}-light`}
        tint={tint}
        glass="ground"
        kind={groundKinds.around}
        reach={[floorReach, at[1]]}
        {...sheds}
        shape={{
          shape: "plane",
          at: [at[0] - floorReach, 0, at[2] - floorReach],
          width: size[0] + 2 * floorReach,
          depth: size[2] + 2 * floorReach,
        }}
      />
      {raised && (
        <Part
          {...shared}
          id={`${id}-support`}
          tint={tint}
          glass="ground"
          kind={groundKinds.legs}
          shape={{ shape: "support", bounds: { at, size }, below: 0 }}
        />
      )}
    </>
  );
}

type RestingProps = Box & {
  id: string;
  services: Lit["services"];
  /** The height of what it stands on, if its light falls on that. */
  floor?: number;
  tint?: Vec3;
  blockAsset?: string;
} & Parameters;
// Glass that nothing happens to. Its light on what it stands on has a margin of
// one cell.
function Resting({
  id,
  at,
  size,
  floor,
  kind,
  tint = light.you,
  // The light is flat, so it cannot share this.
  blockAsset,
  ...props
}: RestingProps & { kind: number }) {
  return (
    <>
      {floor !== undefined && (
        <Part
          {...props}
          id={`${id}-light`}
          tint={tint}
          glass="rest"
          kind={restKinds.foot}
          shape={{
            shape: "plane",
            at: [at[0] - 1, floor, at[2] - 1],
            width: size[0] + 2,
            depth: size[2] + 2,
          }}
        />
      )}
      <Part
        {...props}
        id={id}
        blockAsset={blockAsset}
        tint={tint}
        glass="rest"
        kind={kind}
        shape={{ shape: "block", bounds: { at, size } }}
      />
    </>
  );
}
export const Pedestal = (props: RestingProps) => (
  <Resting {...props} kind={restKinds.block} />
);
export const GlassCube = (props: RestingProps) => (
  <Resting {...props} kind={restKinds.cube} />
);
/** The rim of light around a page. With a `role` it has the light of that. */
export function WindowPane({
  at,
  width,
  height,
  role,
  ...props
}: {
  id: string;
  services: Lit["services"];
  at: Vec3;
  width: number;
  height: number;
  role?: Role;
} & Parameters) {
  return (
    <Part
      {...props}
      tint={role ? light[role] : cold}
      signal={[role ? 1 : 0, 0]}
      glass="rest"
      kind={restKinds.halo}
      shape={{ shape: "pane", bounds: { at, size: [width, height, 0] } }}
    />
  );
}

// All ways share these meshes, so a light starts without waiting for one.
const flat: Shape = { shape: "plane", at: [0, 0, 0], width: 1, depth: 1 };
const edges: Edge[] = ["front", "right", "back", "left"];
export const WayAssets = () => (
  <>
    <BlockAsset id="way-ground" shape={flat} glass="way" />
    <BlockAsset id="unit-block" />
    {edges.map((edge) => (
      <BlockAsset
        key={edge}
        id={`way-${edge}`}
        shape={{ shape: "drop", port: { on: unit, edge, offset: 0 } }}
        glass="way"
      />
    ))}
  </>
);
