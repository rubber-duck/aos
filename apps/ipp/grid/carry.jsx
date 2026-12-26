// A floor glides to where it was put. IPP's springs keep their speed when the
// destination changes, so a drag over many cells is a single motion. One pair
// moves the floor with everything on it, a slower pair the last of its tiles.
import { useEffect, useMemo, useRef, useState } from "react";
import { Animation, AnimationAsset, assetRef } from "@ipp/react";
import { lift, waveSeconds } from "./tiles.js";

const lead = { frequency: 2.4, damping: 0.9 },
  trail = { frequency: 0.95, damping: 0.6 },
  hold = { frequency: 2, damping: 0.55 };
/** How long a floor needs to come to rest, in seconds. */
export const glideSeconds = 0.8;

// The sample time of this clip is a position, in cells from -range to range.
const range = 128;
const source = "grid-carry";
const tracks = {
  x: 0,
  z: 1,
  leadX: 2,
  leadZ: 3,
  trailX: 4,
  trailZ: 5,
  y: 6,
  held: 7,
  // How strong each state of a floor shows.
  ...Object.fromEntries(
    Object.keys(waveSeconds).map((name, i) => [name, 8 + i]),
  ),
  // From one light of the parts of a graph to the other.
  fade: 8 + Object.keys(waveSeconds).length,
};
export function CarryAsset({ contract }) {
  const clip = useMemo(() => {
    const { Transform, CustomMaterial, vec3, vec4 } = contract;
    const place = (name, scale = 1) => ({
      property: {
        component: Transform.id,
        offsets: [Transform.fields[name].offset],
      },
      keys: [-range, range].map((n) => ({
        time: n + range,
        value: { kind: "f32", value: n * scale },
      })),
    });
    const carry = (x, z, held) => ({
      property: { component: CustomMaterial.id, name: "carry" },
      keys: [-range, range].map((n) => ({
        time: n + range,
        value: { kind: "dynamic", value: vec3(n * x, n * z, n * held) },
      })),
    });
    const strength = (_, i) => ({
      property: { component: CustomMaterial.id, name: "states" },
      keys: [-range, range].map((n) => ({
        time: n + range,
        value: {
          kind: "dynamic",
          value: vec4(...[0, 1, 2, 3].map((at) => (at === i ? n : 0))),
        },
      })),
    });
    return {
      duration: 2 * range,
      tracks: [
        place("x"),
        place("z"),
        carry(-1, 0, 0),
        carry(0, -1, 0),
        carry(1, 0, 0),
        carry(0, 1, 0),
        place("y", lift),
        carry(0, 0, 1),
        ...Object.keys(waveSeconds).map(strength),
        {
          property: { component: CustomMaterial.id, name: "fade" },
          keys: [-range, range].map((n) => ({
            time: n + range,
            value: { kind: "dynamic", value: contract.f32(n) },
          })),
        },
      ],
    };
  }, [contract]);
  return <AnimationAsset id={source} clip={clip} />;
}

/** Drives the `track` of each `target` by how far `to` is from `from`. */
export function Spring({ to, from = to, frequency, damping, bindings }) {
  const spring = useRef();
  const [start] = useState(from);
  const moved = useRef(false);
  useEffect(() => {
    // Until its first move the spring has nothing to add.
    if (to === start && !moved.current) return;
    const position = moved.current ? {} : { position: start + range };
    moved.current = true;
    void spring.current?.motion({
      mode: { kind: "spring", target: to + range, frequency, damping },
      min: 0,
      max: 2 * range,
      ...position,
    });
  }, [to, start, frequency, damping]);
  return (
    <Animation
      ref={spring}
      source={assetRef(source)}
      bindings={bindings.map(([target, track]) => ({
        target,
        track: tracks[track],
        additive: true,
        referenceTime: start + range,
      }))}
    />
  );
}

/**
 * Moves the floor `id` with its other `parts` and its anchor to `x` and `z`.
 * They must be authored where the floor was when it was mounted.
 */
export function Carry({ id, anchor, parts, x, z, held }) {
  const along = (axis, front) => [
    ...[id, anchor, ...parts].map((target) => [target, axis]),
    [id, front],
  ];
  return (
    <>
      <Spring to={x} {...lead} bindings={along("x", "leadX")} />
      <Spring to={z} {...lead} bindings={along("z", "leadZ")} />
      <Spring to={x} {...trail} bindings={[[id, "trailX"]]} />
      <Spring to={z} {...trail} bindings={[[id, "trailZ"]]} />
      <Spring
        to={held ? 1 : 0}
        {...hold}
        bindings={[
          [anchor, "y"],
          ...[id, ...parts].map((target) => [target, "held"]),
        ]}
      />
    </>
  );
}
