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
} from "@ipp/react";
import { geometry } from "grid-wasm";
import { roles } from "../web/language.mjs";
import { floorReach, groundKinds } from "./ground-glass.js";
import { authored } from "./materials.js";
import { restKinds } from "./rest-glass.js";
import { linearColor } from "./shade.js";
import { depthOf, lifted } from "./underfoot.js";

const identity = (bytes) => bytes;
/** The light of a role from web/language.mjs, for a material. */
export const light = Object.fromEntries(
  Object.entries(roles).map(([role, tone]) => [role, linearColor(tone.light)]),
);

// The Rust result includes the snapped transform. Never apply the unsnapped
// author coordinates to an IPP entity, even transiently during a React update.
function compile(spec) {
  const part = geometry(spec);
  try {
    return {
      data: part.bytes(),
      center: part.center(),
      size: Array.from(part.size()),
    };
  } finally {
    part.free();
  }
}
const unit = { at: [0, 0, 0], size: [1, 1, 1] };
const unitBlock = { shape: "block", bounds: unit };
/**
 * A `shape` of one unit that many parts can share. Each scales it. All of them
 * have the same `glass`, if it matters.
 */
export function BlockAsset({ id, shape = unitBlock, glass }) {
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
}) {
  return (
    <Entity id={id}>
      {parent && <EntityLink parent={parent} />}
      <Transform {...place} />
      <MeshInstance source={assetRef(mesh)} />
      <CustomMaterial
        source={services.shaders[glass]}
        {...authored(glass, values)}
      />
    </Entity>
  );
}
/**
 * A part of the grid. With `blockAsset` it shares that mesh and scales it. A
 * `shift` along X or Z takes it off the grid.
 */
export function Part({ id, shape, blockAsset, glass, shift, ...props }) {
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
  const [sx, sy, sz] = Array.from(size, (n) => n || 1);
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
export function GridArea({ id, at, size, floor, tint, ...shared }) {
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

// Glass that nothing happens to. Its light on what it stands on has a margin of
// one cell.
function Resting({ id, at, size, floor, kind, tint = light.you, ...props }) {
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
        tint={tint}
        glass="rest"
        kind={kind}
        shape={{ shape: "block", bounds: { at, size } }}
      />
    </>
  );
}
export const Pedestal = (props) => (
  <Resting {...props} kind={restKinds.block} />
);
export const GlassCube = (props) => (
  <Resting {...props} kind={restKinds.cube} />
);
export function WindowPane({ at, width, height, ...props }) {
  return (
    <Part
      {...props}
      tint={light.you}
      glass="rest"
      kind={restKinds.halo}
      shape={{ shape: "pane", bounds: { at, size: [width, height, 0] } }}
    />
  );
}

// All ways share these meshes, so a light starts without waiting for one.
const flat = { shape: "plane", at: [0, 0, 0], width: 1, depth: 1 };
const edges = ["front", "right", "back", "left"].map((edge) => [
  edge,
  { shape: "drop", port: { on: unit, edge, offset: 0 } },
]);
export const WayAssets = () => (
  <>
    <BlockAsset id="way-ground" shape={flat} glass="way" />
    <BlockAsset id="unit-block" />
    {edges.map(([edge, shape]) => (
      <BlockAsset key={edge} id={`way-${edge}`} shape={shape} glass="way" />
    ))}
  </>
);
