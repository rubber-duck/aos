import { useState } from "react";
import {
  Animation,
  AnimationAsset,
  assetRef,
  AttachedWorld,
  Entity,
  Transform,
} from "@ipp/react";
import { buildSeconds } from "./arrival.js";
import { Carry, glideSeconds } from "./carry.jsx";
import { Connection, GridArea } from "./controls.jsx";
import { bounds, link } from "./links.js";
import { FloorState, stillState } from "./states.jsx";

const spatial = { mode: "spatial" };
const child = {
  create: {
    temporary: true,
    selectedSystems: [
      "ipp.animation",
      "ipp.asset-dependencies",
      "ipp.hierarchy",
      "ipp.look-at",
      "ipp.final-propagation",
      "ipp.geometry",
      "ipp.surface",
      "ipp.world-attachment",
      "ipp.camera",
      "ipp.render",
    ],
  },
};

// The glass shader takes linear RGB. Actor-facing colors are sRGB.
export function linearColor(hex) {
  return [1, 3, 5].map((i) => {
    const n = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  });
}

// Plays once, when it is mounted. IPP adds the clip to the `appear` of 0 that
// the parts start with, and holds the sum when the clip ends.
function Arrive({ id, contract, parts, seconds, delay = 0 }) {
  const [clip] = useState(() => ({
    duration: delay + seconds,
    tracks: [
      {
        property: { component: contract.CustomMaterial.id, name: "appear" },
        keys: [
          [0, 0],
          ...(delay ? [[delay, 0]] : []),
          [delay + seconds, 1],
        ].map(([time, n]) => ({
          time,
          value: { kind: "dynamic", value: contract.f32(n) },
        })),
      },
    ],
  }));
  const asset = `${id}-arrive`;
  return (
    <>
      <AnimationAsset id={asset} clip={clip} />
      <Animation
        source={assetRef(asset)}
        autoPlay
        bindings={parts.map((target) => ({ target, track: 0 }))}
      />
    </>
  );
}

const drawSeconds = 0.5;
// A wire waits for the floors at both ends, until they are built and at rest.
function ArrivingConnection({ id, contract, reduced, ends, first, ...props }) {
  const [delay] = useState(() => {
    if (!first) return glideSeconds;
    const now = Date.now();
    const built = ends.map((a) => a.builtAt || now + 1000 * buildSeconds(a));
    return Math.max(0, ...built.map((at) => at - now)) / 1000;
  });
  return (
    <>
      <Connection {...props} id={id} appear={reduced ? 1 : 0} />
      {!reduced && (
        <Arrive
          id={id}
          contract={contract}
          parts={[id, `${id}-from`, `${id}-to`]}
          seconds={drawSeconds}
          delay={delay}
        />
      )}
    </>
  );
}

export function Area({ area, services, source, active }) {
  const { shader, contract, reduced } = services;
  const { id, x, z, elevation, color, ref, held } = area;
  const anchor = `${id}-anchor`;
  const floor = bounds(area);
  // The floor stays authored where it was at first. Springs move it.
  const [first] = useState({ x, z });
  const home = reduced ? area : { ...area, ...first };
  const raised = floor.at[1] > 0 ? [`${id}-support`] : [];
  const parts = [`${id}-light`, ...raised];
  const route = source && link(bounds(source), floor);
  // A wire whose route changes is drawn again.
  const path = route && JSON.stringify(route.via);
  const [firstPath] = useState(path);
  // Irrational steps on both grid axes keep adjacent routes out of phase.
  // A route and both its contacts must share the same offset.
  const phase = first.x * Math.SQRT2 + first.z * Math.sqrt(3);
  const delay = phase - Math.floor(phase);
  return (
    <>
      <GridArea
        active={active}
        delay={delay}
        id={id}
        {...bounds(home)}
        shader={shader}
        tint={linearColor(color)}
        appear={reduced ? 1 : 0}
        {...(reduced && { states: stillState(area.state) })}
      />
      {!reduced && (
        <FloorState
          targets={[id, ...raised]}
          state={area.state}
          said={area.said}
          seen={area.seen}
        />
      )}
      {!reduced && (
        <Arrive
          id={id}
          contract={contract}
          parts={[id, ...parts]}
          seconds={buildSeconds(area)}
        />
      )}
      {route && (
        <ArrivingConnection
          key={path}
          first={path === firstPath}
          id={`${id}-link`}
          ends={[source, area]}
          contract={contract}
          reduced={reduced}
          delay={delay}
          shader={shader}
          tint={linearColor(area.connector)}
          {...route}
        />
      )}
      <Entity id={anchor}>
        <Transform x={home.x} y={elevation} z={home.z} />
      </Entity>
      {!reduced && <Carry {...{ id, anchor, parts, x, z, held }} />}
      <AttachedWorld
        ref={ref}
        anchor={anchor}
        child={child}
        attachment={spatial}
      />
    </>
  );
}
