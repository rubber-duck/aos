import { boxProjection } from "../web/projection.mjs";

export { createShellInput } from "./shell-input.jsx";

import { cameraEffects } from "../web/cyber-glass.mjs";
import { ramp } from "./scene.jsx";

export { createAccessPanel, panelSize } from "./access-panel.jsx";
export { buildSeconds, floors } from "./arrival.js";
export { createOverlay, cyberGlassSkin, ink, palette } from "./cyber-glass.jsx";
export { rgb } from "./glass.js";
export { createDiagramScene } from "./diagram.jsx";
export { createScene, createSpatialScene, glassProgram } from "./scene.jsx";
export { createWindow } from "./windows.jsx";

import { cameraAt, cameraMotion, pose } from "./camera.js";
import { CarryAsset } from "./carry.jsx";
import { idleSeconds } from "./glass.js";
import { bounds } from "./links.js";
import { StateAssets } from "./states.jsx";
import { Area } from "./area.jsx";
import { pulseSeconds } from "./signal.js";
import { Signals } from "./signals.jsx";

export { navigate } from "./camera.js";

import {
  Animation,
  AnimationAsset,
  assetRef,
  CameraRig,
  createRoot,
} from "@ipp/react";
import * as gui from "@ipp/react/gui";
import { initSync } from "grid-wasm";
import { createRef, useMemo } from "react";
import { Part } from "./controls.jsx";

// Only an IPP that can protect a World from other connections has this.
export const { attachTrustedInput } = gui;

export function initialize(module) {
  // IPP React assigns UUIDs to immutable assets. Opaque-origin workers
  // have Web Crypto randomness but can lack the secure-context UUID helper.
  globalThis.crypto.randomUUID ??= () => {
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    const hex = Array.from(b, (n) => n.toString(16).padStart(2, "0")).join("");
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20),
    ].join("-");
  };
  initSync({ module });
}
function GridLights({ services, sources, areas }) {
  const { contract, pulse } = services;
  const clips = useMemo(() => {
    return {
      idle: ramp(contract, "idle", idleSeconds),
      pulse: ramp(contract, "pulse", pulseSeconds),
    };
  }, [contract]);
  const links = areas
    .filter((a) => sources.has(a.id))
    .flatMap(({ id }) => [`${id}-link`, `${id}-link-from`, `${id}-link-to`]);
  const targets = [
    "ground",
    ...areas.flatMap(({ id, elevation }) =>
      elevation > 0.5 ? [id, `${id}-support`] : [id],
    ),
    ...links,
  ];
  const bind = (target) => ({ target, track: 0 });
  return (
    <>
      <AnimationAsset id="grid-idle" clip={clips.idle} />
      <AnimationAsset id="grid-pulse" clip={clips.pulse} />
      <Animation
        source={assetRef("grid-idle")}
        autoPlay
        looping
        bindings={targets.map(bind)}
      />
      <Animation
        source={assetRef("grid-pulse")}
        ref={pulse}
        bindings={targets.map(bind)}
      />
    </>
  );
}

const floor = {
  shape: "block",
  bounds: { at: [-80, -0.25, -80], size: [160, 0.25, 160] },
};
function Grid({ services, areas, sources, camera, active }) {
  const { shader, reduced } = services;
  return (
    <>
      <CameraRig id="grid-camera" {...camera} />
      {!reduced && (
        <GridLights services={services} areas={areas} sources={sources} />
      )}
      {!reduced && <CarryAsset contract={services.contract} />}
      {!reduced && <StateAssets contract={services.contract} />}
      <Part id="ground" shape={floor} form={0} shader={shader} />
      {!reduced && (
        <Signals handle={services.signals} services={services} areas={areas} />
      )}
      {areas.map((area) => (
        <Area
          key={area.id}
          area={area}
          active={area.address === active}
          services={services}
          source={sources.get(area.id)}
        />
      ))}
    </>
  );
}

function frame(width, height, view) {
  const project = boxProjection(width, height, view);
  return (area) => {
    const { x, z, id, address, elevation } = area;
    const [w, h, d] = bounds(area).size;
    const { volume, ...rect } = project(
      [x + w / 2, elevation - h / 2, z + d / 2],
      [w, h, d],
    );
    return {
      ...rect,
      action: `world:${id}`,
      address,
      area: { ...volume, x, z },
    };
  };
}

export function create(host, world, shader, contract, reduced) {
  const services = {
    contract,
    reduced,
    shader,
    pulse: createRef(),
    signals: createRef(),
  };
  const root = createRoot(world, {
    host,
    contract,
    onError: (err) => console.error(err.stack),
  });
  let initial, current, motion;
  // Where a light can start and end. A floor that is not drawn yet has no edge.
  let placed = [];
  return {
    async render(width, height, settings, areas, change) {
      const view = pose(width, height, settings);
      const hit = frame(width, height, view);
      const byAddress = new Map(areas.map((a) => [a.address, a]));
      const sources = new Map();
      for (const area of areas) {
        const source = byAddress.get(area.connectTo);
        if (source && area.connector) sources.set(area.id, source);
      }
      // These leave the camera and the traffic on the grid alone.
      const still = ["effects", "reposition", "state"].includes(change);
      if (!initial || change === "edit" || still) {
        initial ??= cameraAt(view);
        await root.render(
          <Grid
            services={services}
            areas={areas}
            sources={sources}
            active={settings.active}
            camera={{
              ...initial,
              bloom: settings.bloom ? cameraEffects.bloom : 0,
            }}
          />,
        );
      }
      placed = areas;
      if (motion && !still) await motion.move(current, view, change === "fly");
      if (change === "fly" || change === "edit")
        await services.pulse.current?.restart();
      current = view;
      const hits = areas.map(hit);
      return { hits, view, traces: Array.from(sources.keys()) };
    },
    /**
     * Shows messages as light on the grid. `from` and `to` are addresses of
     * Areas or of the applications they belong to. Anything else has no place
     * in the World. Returns the seconds until all of it is dark again.
     */
    signal(messages) {
      const find = (address) =>
        placed.find((a) => a.address === address || a.owner === address);
      const shown = messages.flatMap(({ from, to, reply, failed }) => {
        const ends = { from: find(from), to: find(to), reply, failed };
        if ((!ends.from && !ends.to) || ends.from === ends.to) return [];
        return { ...ends, name: ends.from ? to : from };
      });
      return services.signals.current?.send(shown, placed) ?? 0;
    },
    async bind() {
      const output = await root.bindOutput("grid-camera", "camera");
      motion = cameraMotion(world, contract, output.entity, reduced);
      return output;
    },
    async close() {
      await motion?.stop();
      await root.unmount();
    },
  };
}
