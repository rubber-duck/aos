import { useMemo, useState } from "react";
import {
  Asset,
  CustomMaterial,
  MeshInstance,
  assetRef,
  CanvasWorld,
  createRoot,
  type CustomMaterialProps,
  Entity,
  FlatSurface,
  Transform,
  type TransformProps,
} from "@ipp/react";
import { Style } from "@ipp/react/gui";
import { BlockAsset, GlassCube, Pedestal } from "./controls.tsx";
import { Letters, widthOf } from "./letters.tsx";
import { linearColor } from "./shade.ts";
import { type Arrival, FadeIn, FadeParts, GrowMeshes } from "./fade.tsx";
import { createShaders } from "./materials.ts";
import { fadeSeconds } from "./arrival.ts";
import type { Box, Contract, Host, Vec3, World } from "./types.ts";

/** A block of a spatial actor. */
type Solid = Box & { id: string; kind: "glass" | "pedestal"; color: string };
/** The labels along the front of a chart, in the row of cells at `z`. */
type AxisData = {
  width: number;
  z: number;
  ticks: readonly { x: number; label: string; color: string }[];
  font: string;
};
/** A text on a tilted plane. `at` is its middle. */
type Label = {
  at: Vec3;
  width: number;
  height: number;
  size: number;
  color: string;
  text: string;
  /** In radians. */
  tilt: number;
};
type MeshSource = {
  /** Encoded as IPPM. */
  data: Uint8Array<ArrayBuffer>;
  material: CustomMaterialProps;
};
type Layer = {
  id: string;
  /** One without a `batchId` is known by its place in the list. */
  meshes: readonly (MeshSource & { batchId?: string })[];
  labels: readonly Label[];
};

// All labels share one physical strip. It is angled toward the viewer
// and sits entirely inside the row of grid cells specified by the actor.
export const labelScope = {
  temporary: true,
  selectedSystems: [
    "ipp.lifecycle-publisher",
    "ipp.animation",
    "ipp.asset-dependencies",
    "ipp.hierarchy",
    "ipp.canvas",
    "ipp.gui",
    "ipp.gui-layout",
  ],
};
const axisAnchor = { anchor: "axis" };
function Axis({
  width,
  z,
  ticks,
  font,
  arrival,
}: AxisData & { arrival: Arrival }) {
  const scale = 96;
  const size = 46;
  return (
    <>
      <Entity id="axis">
        <Transform
          x={width / 2}
          y={0.16}
          z={z + 0.5}
          qx={-Math.sin(Math.PI / 6)}
          qw={Math.cos(Math.PI / 6)}
        />
        <FlatSurface width={width} height={0.625} />
      </Entity>
      <CanvasWorld
        create={labelScope}
        extent={[width * scale, 60]}
        unitsPerMetre={scale}
        presentation={axisAnchor}
      >
        <FadeIn {...arrival}>
          {ticks.map(({ x, label, color }, i) => {
            const [red, green, blue] = linearColor(color);
            return (
              <Entity key={i} id={"tick-" + i}>
                <Style
                  x={x * scale - widthOf(label, { size }) / 2}
                  y={4}
                  red={red}
                  green={green}
                  blue={blue}
                />
                <Letters {...{ font, size }} text={label} />
              </Entity>
            );
          })}
        </FadeIn>
      </CanvasWorld>
    </>
  );
}

// Optional glass primitives for a spatial actor. This root and its assets
// are local to the child. Actors can also author the world directly via IPP.
export async function createScene(
  world: World,
  contract: Contract,
  reduced: boolean,
  host: Host,
) {
  const services = { shaders: await createShaders(world, contract, ["rest"]) };
  const root = createRoot(world, { contract, host });
  const arrival = { contract, world, reduced };
  // Parts that were added together arrive together, and once.
  let groups: { key: number; members: Solid[] }[] = [],
    serial = 0;
  function group(parts: readonly Solid[]) {
    const left = new Map(parts.map((part) => [part.id, part]));
    groups = groups
      .map(({ key, members }) => ({
        key,
        members: members.flatMap(({ id, kind }) => {
          const part = left.get(id);
          if (part?.kind !== kind) return [];
          left.delete(id);
          return part;
        }),
      }))
      .filter(({ members }) => members.length);
    if (left.size) groups.push({ key: ++serial, members: [...left.values()] });
    return groups;
  }
  return {
    render(parts: readonly Solid[], axis?: AxisData) {
      return root.render(
        <>
          <BlockAsset id="unit-block" />
          {axis && <Axis {...axis} arrival={arrival} />}
          {group(parts).map(({ key, members }) => (
            <FadeParts
              {...arrival}
              key={key}
              id={"group-" + key}
              targets={members.flatMap(({ id, kind }) =>
                kind === "glass" ? [id, id + "-light"] : [id],
              )}
            >
              {(appear) =>
                members.map(({ id, kind, color, at, size }) => {
                  const Shape = kind === "glass" ? GlassCube : Pedestal;
                  return (
                    <Shape
                      key={id}
                      id={id}
                      blockAsset="unit-block"
                      at={at}
                      {...(kind === "glass" ? { floor: 0 } : {})}
                      size={size}
                      tint={linearColor(color)}
                      services={services}
                      appear={appear}
                    />
                  );
                })
              }
            </FadeParts>
          ))}
        </>,
      );
    },
    close: () => root.unmount(),
  };
}

// A spatial actor supplies IPPM geometry with linear vertex colors and
// centered, tilted text planes. The renderer owns the temporary text worlds.
const identity = (bytes: Uint8Array<ArrayBuffer>) => bytes;
function ColoredMesh({
  id,
  data,
  material,
  place,
}: MeshSource & { id: string; place?: TransformProps }) {
  return (
    <>
      <Asset id={id} data={data} encode={identity} kind={1} />
      <Entity id={"object-" + id}>
        <Transform {...place} />
        <MeshInstance source={assetRef(id)} />
        <CustomMaterial {...material} />
      </Entity>
    </>
  );
}

function Caption({
  id,
  at: [x, y, z],
  width,
  height,
  size,
  color,
  text,
  tilt,
  font,
  arrival,
}: Label & { id: string; font: string; arrival: Arrival }) {
  const presentation = useMemo(() => ({ anchor: id }), [id]);
  const [red, green, blue] = linearColor(color);
  const scale = 256 / width;
  const pixels = Math.round(height * scale);
  const fontSize = size * scale;
  return (
    <>
      <Entity id={id}>
        <Transform
          x={x}
          y={y}
          z={z}
          qx={-Math.sin(tilt / 2)}
          qw={Math.cos(tilt / 2)}
        />
        <FlatSurface width={width} height={height} />
      </Entity>
      <CanvasWorld
        create={labelScope}
        extent={[256, pixels]}
        unitsPerMetre={scale}
        presentation={presentation}
      >
        <FadeIn {...arrival} after={fadeSeconds / 2}>
          <Entity id="caption">
            <Style
              x={128 - widthOf(text, { size: fontSize, face: "name" }) / 2}
              y={(pixels - fontSize * 1.14) / 2}
              red={red}
              green={green}
              blue={blue}
            />
            <Letters {...{ font, text }} size={fontSize} face="name" />
          </Entity>
        </FadeIn>
      </CanvasWorld>
    </>
  );
}

// Key by the caller's ID so removing or reordering a neighboring layer
// retains the other layers' text worlds. A layer arrives as a whole. A mesh or
// label that a later change adds to it, such as a highlight, is there at once.
function SpatialLayer({
  view: { id, meshes, labels },
  font,
  arrival,
}: {
  view: Layer;
  font: string;
  arrival: Arrival;
}) {
  const prefix = "spatial/" + id + "/";
  // IPP keeps the previous mesh visible while its replacement loads.
  // Keep its material attached even when a selection reorders batches.
  const batches = meshes.map(({ batchId, ...mesh }, i) => {
    const key = batchId ?? i;
    return { key, id: prefix + "mesh-" + key, mesh };
  });
  const [first] = useState(() => ({
    meshes: new Set(batches.map(({ key }) => key)),
    labels: labels.length,
  }));
  for (const key of first.meshes)
    if (!batches.some((batch) => batch.key === key)) first.meshes.delete(key);
  first.labels = Math.min(first.labels, labels.length);
  return (
    <>
      <GrowMeshes
        {...arrival}
        id={prefix}
        targets={batches
          .filter(({ key }) => first.meshes.has(key))
          .map(({ id }) => "object-" + id)}
      >
        {(place) =>
          batches.map(({ key, id, mesh }) => (
            <ColoredMesh
              key={key}
              id={id}
              {...mesh}
              place={first.meshes.has(key) ? place : undefined}
            />
          ))
        }
      </GrowMeshes>
      {labels.map((label, i) => (
        <Caption
          key={i}
          id={prefix + "label-" + i}
          {...label}
          font={font}
          arrival={i < first.labels ? arrival : { ...arrival, reduced: true }}
        />
      ))}
    </>
  );
}

export async function createSpatialScene(
  world: World,
  contract: Contract,
  host: Host,
  reduced = false,
) {
  const root = createRoot(world, { contract, host });
  const arrival = { contract, world, reduced };
  return {
    render({ views, font }: { views: readonly Layer[]; font: string }) {
      return root.render(
        <>
          {views.map((view) => (
            <SpatialLayer
              key={view.id}
              view={view}
              font={font}
              arrival={arrival}
            />
          ))}
        </>,
      );
    },
    close: () => root.unmount(),
  };
}
