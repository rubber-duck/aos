import { useMemo, useState } from "react";
import {
  Animation,
  AnimationAsset,
  Asset,
  CustomMaterial,
  MeshInstance,
  assetRef,
  CanvasWorld,
  createRoot,
  Entity,
  FlatSurface,
  Transform,
} from "@ipp/react";
import { Style, Text } from "@ipp/react/gui";
import { BlockAsset, GlassCube, Pedestal } from "./controls.jsx";
import { FadeIn, FadeParts, GrowMeshes } from "./fade.jsx";
import { glass, idleSeconds, vertex } from "./glass.js";
import { linearColor } from "./area.jsx";
import { fadeSeconds } from "./arrival.js";

export function ramp(contract, name, duration) {
  return {
    duration,
    tracks: [
      {
        property: { component: contract.CustomMaterial.id, name },
        keys: [0, 1].map((n) => ({
          time: duration * n,
          value: { kind: "dynamic", value: contract.f32(n) },
        })),
      },
    ],
  };
}

export async function glassProgram(world, contract) {
  const definition = contract.encodeShaderDefinition({
    parameters: {
      dimensions: "vec3",
      tint: "vec3",
      form: "f32",
      delay: "f32",
      idle: "f32",
      pulse: "f32",
      appear: "f32",
      carry: "vec3",
      states: "vec4",
      waves: "vec4",
    },
    backends: { "glsl-es-300": { fragment: glass, vertex } },
  });
  return (await world.createAsset(13, definition.buffer)).source;
}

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
function Axis({ width, z, ticks, font, arrival }) {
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
                  x={x * scale - label.length * size * 0.27}
                  y={4}
                  red={red}
                  green={green}
                  blue={blue}
                />
                <Text source={font} text={label} font_size={size} />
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
export async function createScene(world, contract, reduced, host) {
  const shader = await glassProgram(world, contract);
  const root = createRoot(world, { contract, host });
  const idle = ramp(contract, "idle", idleSeconds);
  const arrival = { contract, world, reduced };
  // Parts that were added together arrive together, and once.
  let groups = [],
    serial = 0;
  function group(parts) {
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
    render(parts, axis) {
      const bindings = parts
        .filter((p) => p.kind === "glass")
        .map((p) => ({ target: p.id, track: 0 }));
      return root.render(
        <>
          <BlockAsset id="unit-block" />
          {axis && <Axis {...axis} arrival={arrival} />}
          {!reduced && bindings.length > 0 && (
            <>
              <AnimationAsset id="idle" clip={idle} />
              <Animation
                source={assetRef("idle")}
                autoPlay
                looping
                bindings={bindings}
              />
            </>
          )}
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
                      shader={shader}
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
const identity = (bytes) => bytes;
function ColoredMesh({ id, data, material, place }) {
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
}) {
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
              x={128 - Array.from(text).length * fontSize * 0.27}
              y={(pixels - fontSize * 1.14) / 2}
              red={red}
              green={green}
              blue={blue}
            />
            <Text source={font} text={text} font_size={fontSize} />
          </Entity>
        </FadeIn>
      </CanvasWorld>
    </>
  );
}

// Key by the caller's ID so removing or reordering a neighboring layer
// retains the other layers' text worlds. A layer arrives as a whole. A mesh or
// label that a later change adds to it, such as a highlight, is there at once.
function SpatialLayer({ view: { id, meshes, labels }, font, arrival }) {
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
          arrival={i < first.labels ? arrival : { reduced: true }}
        />
      ))}
    </>
  );
}

export async function createSpatialScene(
  world,
  contract,
  host,
  reduced = false,
) {
  const root = createRoot(world, { contract, host });
  const arrival = { contract, world, reduced };
  return {
    render({ views, font }) {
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
