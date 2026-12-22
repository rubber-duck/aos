import { boxProjection } from "../web/projection.mjs";
export { createShellInput } from "./shell-input.jsx";
import { cameraEffects } from "../web/cyber-glass.mjs";
import { ramp } from "./scene.jsx";
export { glassProgram, createScene, createSpatialScene } from "./scene.jsx";
export { ink, palette, createOverlay, cyberGlassSkin } from "./cyber-glass.jsx";
export { createWindow } from "./windows.jsx";
export { rgb } from "./glass.js";
import { idleSeconds } from "./glass.js";
import { bounds, Subgrid } from "./subgrid.jsx";
import { cameraAt, cameraMotion, pose } from "./camera.js";
export { navigate } from "./camera.js";
import { createRef, useMemo } from "react";
import {
  createRoot,
  CameraRig,
  Animation,
  AnimationAsset,
  assetRef,
} from "@ipp/react";
import { initSync } from "grid-wasm";
import { Part } from "./controls.jsx";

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
      pulse: ramp(contract, "pulse", 1.32),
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
      <Part id="ground" shape={floor} form={0} shader={shader} />
      {areas.map((area) => (
        <Subgrid
          key={area.id}
          area={area}
          active={area.address === active}
          shader={shader}
          sourceShelf={sources.get(area.id)}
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
      shelf: { ...volume, x, z },
    };
  };
}

export function create(host, world, shader, contract, reduced) {
  const services = { contract, reduced, shader, pulse: createRef() };
  const root = createRoot(world, {
    host,
    contract,
    onError: (err) => console.error(err.stack),
  });
  let initial, current, motion;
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
      if (
        !initial ||
        change === "edit" ||
        change === "effects" ||
        change === "reposition"
      ) {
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
      if (motion && change !== "effects" && change !== "reposition")
        await motion.move(current, view, change === "fly");
      if (change === "fly" || change === "edit")
        await services.pulse.current?.restart();
      current = view;
      const hits = areas.map(hit);
      return { hits, view, traces: Array.from(sources.keys()) };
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
