import { ink as colors } from "./cyber-glass.jsx";
import { useMemo } from "react";
import {
  Asset,
  assetRef,
  CustomMaterial,
  Entity,
  MeshInstance,
  Transform,
} from "@ipp/react";
import { geometry } from "grid-wasm";

export const ice = colors.accent.slice(0, 3),
  gold = colors.amber.slice(0, 3),
  coral = colors.error.slice(0, 3);
const identity = (bytes) => bytes;
const still = [0, 0, 0];
const none = [0, 0, 0, 0];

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
const unitBlock = {
  shape: "block",
  bounds: { at: [0, 0, 0], size: [1, 1, 1] },
};
/** A `shape` of one unit that many parts can share. Each scales it. */
export function BlockAsset({ id, shape = unitBlock }) {
  const source = JSON.stringify(shape);
  const { data } = useMemo(() => compile(source), [source]);
  return <Asset id={id} data={data} encode={identity} kind={1} />;
}

export function Part({
  id,
  shape,
  shader,
  tint = ice,
  form,
  delay = 0,
  appear = 1,
  states = none,
  carry = still,
  waves = none,
  blockAsset,
}) {
  const source = JSON.stringify(shape);
  const {
    data,
    center: [x, y, z],
    size,
  } = useMemo(() => compile(source), [source]);
  const name = blockAsset ?? `mesh-${id}`;
  // A flat shape keeps its scale across.
  const [sx, sy, sz] = Array.from(size, (n) => n || 1);
  const scale = blockAsset ? { sx, sy, sz } : {};
  return (
    <>
      {!blockAsset && (
        <Asset id={name} data={data} encode={identity} kind={1} />
      )}
      <Entity id={id}>
        <Transform x={x} y={y} z={z} {...scale} />
        <MeshInstance source={assetRef(name)} />
        <CustomMaterial
          source={shader}
          alpha_mode={form <= 2 ? 0 : 2}
          dimensions={size}
          tint={tint}
          form={blockAsset && form === 3 ? 3.5 : form}
          delay={delay}
          idle={0}
          pulse={0}
          appear={appear}
          carry={carry}
          states={states}
          waves={waves}
        />
      </Entity>
    </>
  );
}

// Only the receiving surface is shaded. The opaque slab and every
// transparent piece retain their existing depth and picking geometry.
function Footprint({ at, width, depth, form, id, shader, tint, appear }) {
  return (
    <Part
      id={id + "-light"}
      shader={shader}
      tint={tint}
      form={form}
      appear={appear}
      shape={{ shape: "plane", at, width, depth }}
    />
  );
}

export function GridArea({ at, size, below = 0, active, ...props }) {
  return (
    <>
      <Part
        {...props}
        shape={{ shape: "tiles", bounds: { at, size } }}
        form={active ? 1.25 : 1}
      />
      {/* The floor is drawn here before it rises. A raised one also has a
          shadow. */}
      <Footprint
        {...props}
        at={[at[0] - 1, below, at[2] - 1]}
        width={size[0] + 2}
        depth={size[2] + 2}
        form={at[1] > below ? 2.625 : 2.5625}
      />
      {at[1] > below && (
        <Part
          {...props}
          id={`${props.id}-support`}
          shape={{ shape: "support", bounds: { at, size }, below }}
          form={3}
        />
      )}
    </>
  );
}
export function Pedestal({ at, size, ...props }) {
  return (
    <Part
      {...props}
      shape={{ shape: "block", bounds: { at, size } }}
      form={2}
    />
  );
}
export function GlassCube({
  at,
  size,
  below,
  floor = below ?? at[1],
  ...props
}) {
  return (
    <>
      <Footprint
        {...props}
        at={[at[0] - 1, floor, at[2] - 1]}
        width={size[0] + 2}
        depth={size[2] + 2}
        form={2.75}
      />
      <Part
        {...props}
        shape={{
          shape: below === undefined ? "block" : "shelf",
          bounds: { at, size },
          below,
        }}
        form={3}
      />
    </>
  );
}
export function WindowPane({ at, width, height, ...props }) {
  return (
    <Part
      {...props}
      shape={{ shape: "pane", bounds: { at, size: [width, height, 0] } }}
      form={4}
    />
  );
}
export function Port({ on, edge, offset, receiver = false, ...props }) {
  return (
    <Part
      {...props}
      shape={{ shape: "port", port: { on, edge, offset } }}
      form={receiver ? 5.25 : 5}
    />
  );
}
export function Connection({ from, to, via, ...props }) {
  return (
    <>
      <Port {...props} id={`${props.id}-from`} {...from} />
      <Port {...props} id={`${props.id}-to`} {...to} receiver />
      <Part
        {...props}
        shape={{ shape: "connection", from, to, via }}
        form={6}
      />
    </>
  );
}
