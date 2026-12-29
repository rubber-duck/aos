import { boxProjection } from "../web/projection.mjs";

export { createShellInput } from "./shell-input.jsx";

import { cameraEffects } from "../web/cyber-glass.mjs";

export { createAccessPanel, panelSize } from "./access-panel.jsx";
export { floors } from "./arrival.js";
export { createOverlay, cyberGlassSkin, ink, palette } from "./cyber-glass.jsx";
export { createDiagramScene } from "./diagram.jsx";
export { createShaders } from "./materials.js";
export { createScene, createSpatialScene } from "./scene.jsx";
export { createWindow } from "./windows.jsx";

import { height as heights } from "../web/language.mjs";
import { buildSeconds, foldSeconds, growSeconds } from "./arrival.js";
import { cameraAt, cameraMotion, pose } from "./camera.js";
import { idleSeconds } from "../web/ground.mjs";
import { Area } from "./area.jsx";
import { Part, WayAssets } from "./controls.jsx";
import { DriveAssets, Run } from "./drive.jsx";
import { FocusLine } from "./focus-line.jsx";
import { groundKinds } from "./ground-glass.js";
import { bounds } from "./links.js";
import { useMessages } from "./messages.jsx";
import { useOwnerLines } from "./owner-lines.jsx";
import { LookAssets, useLook } from "./reading.jsx";
import { useVoice } from "./voice-area.jsx";
import { Focus } from "./way.jsx";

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
import { createRef, useMemo, useState } from "react";

/** How long a floor needs for something, see `Times` in world/world-manager.ts. */
export const times = {
  build: buildSeconds,
  grow: growSeconds,
  fold: foldSeconds,
};
/**
 * How much higher or lower everything on a floor stands. `active` is the address
 * of the one with the focus. Whatever is pressed there is found with it.
 */
export const raiseOf = ({ address, broken }, active) =>
  (address === active ? heights.focus : 0) + (broken ? heights.pressed : 0);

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
/** The breath of the ground, for everything that takes part in it. */
function Breath({ services, targets }) {
  const { contract } = services;
  const clip = useMemo(
    () => ({
      duration: idleSeconds,
      tracks: [
        {
          property: { component: contract.CustomMaterial.id, name: "idle" },
          keys: [0, 1].map((n) => ({
            time: idleSeconds * n,
            value: { kind: "dynamic", value: contract.f32(n) },
          })),
        },
      ],
    }),
    [contract],
  );
  return (
    <>
      <AnimationAsset id="grid-idle" clip={clip} />
      <Animation
        source={assetRef("grid-idle")}
        autoPlay
        looping
        bindings={targets.map((target) => ({ target, track: 0 }))}
      />
    </>
  );
}

const solid = {
  shape: "block",
  bounds: { at: [-80, -0.25, -80], size: [160, 0.25, 160] },
};
/** A closed floor stays until its tiles are back in the ground. */
function useLeaving(areas, reduced) {
  const [last, setLast] = useState(areas);
  const [left, setLeft] = useState([]);
  if (last !== areas) {
    const here = new Set(areas.map((a) => a.id));
    const gone = last.filter((a) => !here.has(a.id));
    // Whatever takes the place of a closed floor is more important.
    const free = (a) =>
      areas.every(
        (b) =>
          a.x + a.width <= b.x ||
          b.x + b.width <= a.x ||
          a.z + a.depth <= b.z ||
          b.z + b.depth <= a.z,
      );
    setLast(areas);
    setLeft(
      reduced ? [] : [...left, ...gone.filter((a) => !a.refused)].filter(free),
    );
  }
  return [left, (area) => setLeft((old) => old.filter((a) => a !== area))];
}

/** How long the ground takes to go dark, or to wake up, in seconds. */
const asleep = 1.6,
  awake = 0.9;
export const lostSeconds = Math.max(asleep, awake);
/**
 * How far the connection is lost: 0 alive, 1 lost and 2 alive again. What is
 * authored, and the keys of the way from there.
 */
function useLost(lost) {
  const [state, setState] = useState({ at: 0, n: 0 });
  let now = state;
  if (lost !== (state.to === 1)) {
    if (lost) now = { at: 0, to: 1, seconds: asleep, n: state.n + 1 };
    else if (state.to === 1)
      now = { at: 1, to: 2, seconds: awake, n: state.n + 1 };
  }
  if (now !== state) setState(now);
  return now;
}

function Grid({ services: given, areas, camera, active, lost, hand }) {
  const { reduced, contract } = given;
  const life = useLost(lost);
  const services = { ...given, lost: reduced ? (lost ? 1 : 0) : life.at };
  const [left, gone] = useLeaving(areas, reduced);
  const focus = areas.find((a) => a.address === active)?.id;
  const messages = useMessages(given.messages, services, areas);
  const look = useLook(given.look, services, areas);
  const voice = useVoice(given.voice, services, areas);
  const owners = useOwnerLines({
    areas,
    focus: [active, hand?.address],
    services,
  });
  const byAddress = new Map(areas.map((a) => [a.address, a]));
  const all = [
    ...areas.map((area) => ({ area })),
    ...left.map((area) => ({
      area,
      leaving: true,
      onGone: () => gone(area),
    })),
  ];
  // Whatever breathes and goes dark with the ground.
  const targets = [
    "ground",
    ...[messages, look, voice, owners].flatMap(({ grounds }) => grounds),
    ...[...areas, ...left, ...messages.floors].flatMap(({ id, elevation }) => [
      id,
      `${id}-light`,
      ...(elevation > 0.5 ? [`${id}-support`] : []),
    ]),
  ];
  return (
    <Focus.Provider value={focus}>
      <CameraRig id="grid-camera" {...camera} />
      <WayAssets />
      <LookAssets contract={contract} />
      {!reduced && <DriveAssets contract={contract} />}
      {!reduced && <Breath services={services} targets={targets} />}
      {!reduced && life.to !== undefined && (
        <Run
          key={life.n}
          id={`grid-lost-${life.n}`}
          contract={contract}
          targets={targets}
          keys={{
            lost: [
              [0, life.at],
              [life.seconds, life.to],
            ],
          }}
        />
      )}
      <Part
        id="ground"
        shape={solid}
        glass="ground"
        kind={groundKinds.ground}
        services={services}
        lost={services.lost}
      />
      {all.map(({ area, ...rest }) => (
        <Area
          key={area.id}
          area={area}
          areas={areas}
          owner={byAddress.get(area.connectTo)}
          hand={hand?.address === area.address ? hand : undefined}
          doors={messages.doorsOf(area.id)}
          held={messages.heldOf(area.id)}
          voice={voice.on(area)}
          services={services}
          {...rest}
        />
      ))}
      {messages.floors.map(({ used, ...area }) => (
        <Area
          key={area.id}
          simple
          leaving={!used}
          area={area}
          areas={areas}
          doors={messages.doorsOf(area.id)}
          held={messages.heldOf(area.id)}
          services={services}
        />
      ))}
      {messages.elements}
      {look.elements}
      {voice.elements}
      {owners.elements}
      <FocusLine areas={areas} focus={focus} services={services} />
    </Focus.Provider>
  );
}

function frame(width, height, view, active) {
  const project = boxProjection(width, height, view);
  return (area) => {
    const { x, z, id, address } = area;
    // A broken floor only loses some of its tiles.
    const elevation = area.elevation + (address === active ? heights.focus : 0);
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

export function create(host, world, shaders, contract, reduced) {
  const services = {
    contract,
    reduced,
    shaders,
    messages: createRef(),
    look: createRef(),
    voice: createRef(),
  };
  const root = createRoot(world, {
    host,
    contract,
    onError: (err) => console.error(err.stack),
  });
  let initial, current, motion, active;
  return {
    async render(width, height, settings, areas, change) {
      const view = pose(width, height, settings);
      const hit = frame(width, height, view, settings.active);
      // These leave the camera and the traffic on the grid alone.
      const still = ["effects", "reposition", "state"].includes(change);
      if (
        !initial ||
        change === "edit" ||
        still ||
        settings.active !== active
      ) {
        initial ??= cameraAt(view);
        await root.render(
          <Grid
            services={services}
            areas={areas}
            active={settings.active}
            lost={settings.lost === true}
            hand={settings.hand}
            camera={{
              ...initial,
              bloom: settings.bloom ? cameraEffects.bloom : 0,
            }}
          />,
        );
      }
      if (settings.active !== active) {
        active = settings.active;
        const floor = areas.find((a) => a.address === active);
        services.messages.current?.seen(floor?.id);
      }
      if (motion && !still) await motion.move(current, view, change === "fly");
      current = view;
      const hits = areas.map(hit);
      return { hits, view };
    },
    /**
     * Shows messages as light on the ground, see `Signal` in world/room.ts.
     * Their ends are addresses of Areas or of the applications they belong to.
     * Returns for how many seconds something moves.
     */
    signal: (messages) => services.messages.current?.send(messages) ?? 0,
    /**
     * Shows what agents read, point at and say, see `Senses` in world/room.ts.
     * Returns for how many seconds something moves.
     */
    sense(kind, value) {
      const { look, voice } = services;
      const { [kind]: show } = { ...look.current, ...voice.current };
      return show?.(value) ?? 0;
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
