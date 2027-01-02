import { boxProjection } from "../web/projection.mjs";

export { createShellInput } from "./shell-input.tsx";

export { createAccessPanel, panelSize } from "./access-panel.tsx";
export { floors } from "./arrival.ts";
export { createOverlay, cyberGlassSkin, ink, palette } from "./cyber-glass.tsx";
export { createDiagramScene } from "./diagram.tsx";
export { setLook } from "./look.ts";
export { createShaders } from "./materials.ts";
export { createScene, createSpatialScene } from "./scene.tsx";
export { createWindow } from "./windows.tsx";

import { height as heights } from "../web/language.mjs";
import { buildSeconds, foldSeconds, growSeconds } from "./arrival.ts";
import { cameraAt, cameraLight, cameraMotion, pose } from "./camera.ts";
import { idleSeconds } from "../web/ground.mjs";
import { Area } from "./area.tsx";
import { Part, type Shape, WayAssets } from "./controls.tsx";
import { type CubeHandle, useCube } from "./cube.tsx";
import { DriveAssets, Run } from "./drive.tsx";
import { FocusLine } from "./focus-line.tsx";
import { groundKinds } from "./ground-glass.ts";
import { bounds } from "./links.ts";
import { type Messages, useMessages } from "./messages.tsx";
import { useOwnerLines } from "./owner-lines.tsx";
import { LookAssets, type LookHandle, useLook } from "./reading.tsx";
import { Focus } from "./way.tsx";
import { overlap } from "./ways.ts";

export { navigate } from "./camera.ts";

import {
  Animation,
  AnimationAsset,
  assetRef,
  CameraRig,
  createRoot,
} from "@ipp/react";
import * as gui from "@ipp/react/gui";
import { initSync } from "grid-wasm";
import { createRef, type RefObject, useMemo, useState } from "react";
import type { AnimationClipSource } from "@ipp/sdk";
import type { Hand, Settings, Signal } from "../world/room";
import type { Area as WorldArea, Berth } from "../world/world-manager";
import type { Contract, Host, Services, World } from "./types.ts";

/** What a CameraRig gets. */
type Camera = ReturnType<typeof cameraAt> & ReturnType<typeof cameraLight.of>;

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
export const raiseOf = (
  { address, broken }: Pick<WorldArea, "address" | "broken">,
  active?: string,
) => (address === active ? heights.focus : 0) + (broken ? heights.pressed : 0);

// Only an IPP that can protect a World from other connections has this.
export const { attachTrustedInput } = gui as {
  attachTrustedInput?: (...options: never[]) => unknown;
};

export function initialize(module: BufferSource | WebAssembly.Module) {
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
    ].join("-") as ReturnType<Crypto["randomUUID"]>;
  };
  initSync({ module });
}
/** The breath of the ground, for everything that takes part in it. */
function Breath({
  services,
  targets,
}: {
  services: Services;
  targets: string[];
}) {
  const { contract } = services;
  const clip = useMemo(
    (): AnimationClipSource => ({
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

const solid: Shape = {
  shape: "block",
  bounds: { at: [-80, -0.25, -80], size: [160, 0.25, 160] },
};
/** A closed floor stays until its tiles are back in the ground. */
function useLeaving(
  areas: WorldArea[],
  reduced: boolean,
): [WorldArea[], (area: WorldArea) => void] {
  const [last, setLast] = useState(areas);
  const [left, setLeft] = useState<WorldArea[]>([]);
  if (last !== areas) {
    const here = new Set(areas.map((a) => a.id));
    const gone = last.filter((a) => !here.has(a.id));
    // Whatever takes the place of a closed floor is more important.
    const free = (a: WorldArea) => !areas.some((b) => overlap(a, b));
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
/** From `at` it goes `to` the next value in so many seconds. */
type Lost = { at: number; n: number; way?: { to: number; seconds: number } };
/**
 * How far the connection is lost: 0 alive, 1 lost and 2 alive again. What is
 * authored, and the keys of the way from there.
 */
function useLost(lost: boolean) {
  const [state, setState] = useState<Lost>({ at: 0, n: 0 });
  let now = state;
  const n = state.n + 1;
  if (lost !== (state.way?.to === 1))
    now = lost
      ? { at: 0, way: { to: 1, seconds: asleep }, n }
      : { at: 1, way: { to: 2, seconds: awake }, n };
  if (now !== state) setState(now);
  return now;
}

function Grid({
  services: given,
  areas,
  camera,
  active,
  lost,
  hand,
  berth,
}: {
  services: WorldServices;
  areas: WorldArea[];
  camera: Camera;
  active?: string;
  lost: boolean;
  hand?: Hand;
  berth?: Berth;
}) {
  const { reduced, contract } = given;
  const life = useLost(lost);
  const services = { ...given, lost: reduced ? (lost ? 1 : 0) : life.at };
  const [left, gone] = useLeaving(areas, reduced);
  const focus = areas.find((a) => a.address === active)?.id;
  const messages = useMessages(given.messages, services, areas);
  const look = useLook(given.look, services, areas);
  const cube = useCube(given.cube, services, areas, berth);
  const owners = useOwnerLines({
    areas,
    focus: [active, hand?.address],
    services,
  });
  const byAddress = new Map(areas.map((a) => [a.address, a]));
  const all: { area: WorldArea; leaving?: boolean; onGone?(): void }[] = [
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
    ...[messages, look, cube, owners].flatMap(({ grounds }) => grounds),
    ...[...areas, ...left, ...messages.floors, ...cube.floors].flatMap(
      ({ id, elevation }) => [
        id,
        `${id}-light`,
        ...(elevation > 0.5 ? [`${id}-support`] : []),
      ],
    ),
  ];
  return (
    <Focus.Provider value={focus}>
      <CameraRig id="grid-camera" {...camera} />
      <WayAssets />
      <LookAssets contract={contract} />
      {/* The cube is moved by them also without motion, but at once. */}
      {(!reduced || cube.elements) && <DriveAssets contract={contract} />}
      {!reduced && <Breath services={services} targets={targets} />}
      {!reduced && life.way && (
        <Run
          key={life.n}
          id={`grid-lost-${life.n}`}
          contract={contract}
          targets={targets}
          keys={{
            lost: [
              [0, life.at],
              [life.way.seconds, life.way.to],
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
          owner={byAddress.get(area.connectTo ?? "")}
          hand={hand?.address === area.address ? hand : undefined}
          doors={messages.doorsOf(area.id)}
          held={messages.heldOf(area.id)}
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
      {cube.floors.map(({ leaving, onGone, ...area }) => (
        <Area
          key={area.id}
          simple
          {...{ area, areas, leaving, onGone, services }}
        />
      ))}
      {messages.elements}
      {look.elements}
      {cube.elements}
      {owners.elements}
      <FocusLine areas={areas} focus={focus} services={services} />
    </Focus.Provider>
  );
}

function frame(width: number, height: number, view: number[], active?: string) {
  const project = boxProjection(width, height, view);
  return (area: WorldArea) => {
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

/** What the World has beyond its parts: where actors say what goes on. */
type WorldServices = Services & {
  world: World;
  messages: RefObject<Messages | null>;
  look: RefObject<LookHandle | null>;
  cube: RefObject<CubeHandle | null>;
};

export function create(
  host: Host,
  world: World,
  shaders: Services["shaders"],
  contract: Contract,
  reduced: boolean,
) {
  const services: WorldServices = {
    contract,
    reduced,
    shaders,
    world,
    messages: createRef(),
    look: createRef(),
    cube: createRef(),
  };
  const root = createRoot(world, {
    host,
    contract,
    onError: (err) => console.error(err instanceof Error ? err.stack : err),
  });
  let initial: Camera | undefined,
    current: number[] | undefined,
    motion: ReturnType<typeof cameraMotion> | undefined,
    first: Settings | undefined,
    light: ReturnType<typeof cameraLight> | undefined,
    active: string | undefined;
  return {
    async render(
      width: number,
      height: number,
      settings: Settings,
      areas: WorldArea[],
      change?: string,
    ) {
      const view = pose(width, height, settings);
      const hit = frame(width, height, view, settings.active);
      // These leave the camera and the traffic on the grid alone.
      const still = ["effects", "reposition", "state"].includes(change ?? "");
      if (change === "effects" && light) await light.set(settings);
      else if (
        !initial ||
        change === "edit" ||
        still ||
        settings.active !== active
      ) {
        first ??= settings;
        initial ??= { ...cameraAt(view), ...cameraLight.of(settings) };
        await root.render(
          <Grid
            services={services}
            areas={areas}
            active={settings.active}
            lost={settings.lost === true}
            hand={settings.hand}
            berth={settings.berth}
            camera={initial}
          />,
        );
      }
      if (settings.active !== active) {
        active = settings.active;
        const floor = areas.find((a) => a.address === active);
        services.messages.current?.seen(floor?.id);
      }
      if (motion && current && !still)
        await motion.move(current, view, change === "fly");
      current = view;
      const hits = areas.map(hit);
      return { hits, view };
    },
    /**
     * Shows messages as light on the ground, see `Signal` in world/room.ts.
     * Their ends are addresses of Areas or of the applications they belong to.
     * Returns for how many seconds something moves.
     */
    signal: (messages: Signal[]) =>
      services.messages.current?.send(messages) ?? 0,
    /**
     * Shows what agents read, point at and say, see `Senses` in world/room.ts.
     * Returns for how many seconds something moves.
     */
    sense(kind: string, value: unknown): number {
      const { look, cube } = services;
      const shows: Record<string, ((value: never) => number) | undefined> = {
        ...look.current,
        ...cube.current,
      };
      return shows[kind]?.(value as never) ?? 0;
    },
    async bind() {
      if (!first) throw Error("Nothing has been drawn yet");
      const output = await root.bindOutput("grid-camera", "camera");
      motion = cameraMotion(world, contract, output.entity, reduced);
      light = cameraLight(world, contract, output.entity, reduced, first);
      return output;
    },
    async close() {
      light?.stop();
      await motion?.stop();
      await root.unmount();
    },
  };
}
