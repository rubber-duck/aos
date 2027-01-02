import { homeView } from "../web/ground.mjs";
import { seconds } from "../web/language.mjs";
import { bloomOf, bloomUnits, mirrorOf } from "../web/light.mjs";
import type { ClientAssetSource, Command, EntityRef } from "@ipp/sdk";
import type { Settings } from "../world/room";
import type { Contract, Vec3, World } from "./types.ts";

/**
 * The point in the middle of the screen, the yaw and the pitch of the camera in
 * degrees and how many cells the screen is high.
 */
type View = number[];
/** How the user has set the light. */
type Light = Pick<Settings, "bloom" | "neon" | "beacon" | "room" | "glow">;
// Free orbit. A preset or focus jump writes a single pose.
const rad = Math.PI / 180;
const clamp = (n: number, low: number, high: number) =>
  Math.min(high, Math.max(low, n));

export function pose(width: number, height: number, settings: Settings): View {
  if (settings.pose) return settings.pose;
  if (settings.view === "plan")
    return [0, 0, 0, 0, 89.99, Math.max(28, (38 * height) / width)];
  return homeView(width, height);
}

export function navigate(
  width: number,
  height: number,
  settings: Settings,
  delta: number[],
): View {
  const [x, y, z, yaw, pitch, h] = pose(width, height, settings);
  const [orbitX, orbitY, panX, panY, zoom] = delta;
  const a = yaw * rad,
    b = pitch * rad;
  const unit = h / height;
  // Drag the world in the screen plane. Orthographic depth is irrelevant.
  const dx = unit * (panX * Math.cos(a) + panY * Math.sin(a) * Math.sin(b));
  const dz = unit * (-panX * Math.sin(a) + panY * Math.cos(a) * Math.sin(b));
  return [
    clamp(x - dx, -32, 32),
    clamp(y + unit * panY * Math.cos(b), -10, 20),
    clamp(z - dz, -32, 32),
    clamp(yaw - orbitX * 0.25, -72, 72),
    clamp(pitch + orbitY * 0.22, 3, 89.99),
    clamp(h * Math.exp(zoom), 3, Math.max(55, (45 * height) / width)),
  ];
}

export function cameraAt([x, y, z, yaw, pitch, orthoHeight]: View) {
  const a = yaw * rad,
    b = pitch * rad;
  const lookAt: Vec3 = [x, y, z];
  const position = [
    Math.sin(a) * Math.cos(b),
    Math.sin(b),
    Math.cos(a) * Math.cos(b),
  ].map((n, i) => lookAt[i] + n * 70) as Vec3;
  return { position, lookAt, orthoHeight, near: 0.1, far: 200 };
}

/** A number of a component, and how it is set. */
type Field = [
  component: { id: number; fields: Record<string, { offset: number }> },
  name: string,
  set: (entity: EntityRef, value: number) => Command,
];
// Retain the same bound IPP camera. Direct gestures write one tiny batch.
// Preset flights are sampled by IPP's animation system in the renderer worker.
export function cameraMotion(
  world: World,
  contract: Contract,
  target: bigint,
  reduced: boolean,
) {
  const { Camera, LookAt, Transform, Entity, encodeAnimationClip } = contract;
  const fields: Field[] = [
    [Transform, "x", Transform.setX],
    [Transform, "y", Transform.setY],
    [Transform, "z", Transform.setZ],
    [LookAt, "point_x", LookAt.setPoint_x],
    [LookAt, "point_y", LookAt.setPoint_y],
    [LookAt, "point_z", LookAt.setPoint_z],
    [Camera, "ortho_height", Camera.setOrtho_height],
  ];
  const values = (p: View) => {
    const c = cameraAt(p);
    return [...c.position, ...c.lookAt, c.orthoHeight];
  };
  let flight: { controller: bigint; clip: ClientAssetSource } | undefined;
  async function stop() {
    if (!flight) return;
    await world.deleteAnimationController(flight.controller);
    await world.releaseAsset(flight.clip);
    flight = undefined;
  }
  async function move(from: View, to: View, animate: boolean) {
    if (from.every((n, i) => n === to[i])) return;
    await stop();
    // IPP adds a clip's change from its first key to the authored values.
    // Removing the previous controller also removes its contribution.
    const fly = animate && !reduced;
    const base = values(fly ? from : to);
    const result = await world.batch(
      fields.map(([, , set], i) => set(Entity.handle(target), base[i])),
    );
    if (!result.ok) throw Error(result.error.reason);
    if (!fly) return;
    const duration = 0.62;
    const samples = Array.from({ length: 25 }, (_, i) => {
      const t = i / 24,
        u = t * t * (3 - 2 * t);
      return values(
        from.map((v, k) =>
          k === 5 ? v * (to[k] / v) ** u : v + (to[k] - v) * u,
        ),
      );
    });
    const tracks = fields.map(([component, name], i) => ({
      property: {
        component: component.id,
        offsets: [component.fields[name].offset],
      },
      keys: samples.map((sample, j) => ({
        time: (duration * j) / 24,
        value: { kind: "f32" as const, value: sample[i] },
      })),
    }));
    const clip = await world.createAsset(
      10,
      encodeAnimationClip({ duration, tracks }).buffer,
    );
    const controller = await world.createAnimationController({
      drivers: tracks.map(({ property }, track) => ({
        property,
        track,
        target,
        source: clip.source,
      })),
      looping: false,
      speed: 1,
    });
    flight = { controller, clip };
    await world.controlAnimationController(controller, { action: "play" });
  }
  return { move, stop };
}

/** The bloom and the reflections that say how the user has set the light. */
const gains = ({ bloom, neon, beacon, room, glow }: Light) => ({
  bloom: bloomOf({ bloom, neon, beacon, room, glow }) / bloomUnits,
  reflections: mirrorOf({ neon, glow }),
});
/**
 * Sets the light of the same camera. Only the beacon takes its time, and a dial
 * shows at once. IPP can not animate these two values, so they are written a few
 * times. An actor that is busy only makes the steps larger.
 */
export function cameraLight(
  world: World,
  contract: Contract,
  target: bigint,
  reduced: boolean,
  first: Light,
) {
  const { Camera, Entity } = contract;
  let beacon = first.beacon === true,
    run = 0,
    timer: ReturnType<typeof setTimeout> | undefined;
  async function write({ bloom, reflections }: ReturnType<typeof gains>) {
    const camera = Entity.handle(target);
    const result = await world.batch([
      Camera.setBloom(camera, bloom),
      Camera.setReflections(camera, reflections),
    ]);
    if (!result.ok) throw Error(result.error.reason);
  }
  function stop() {
    run++;
    clearTimeout(timer);
  }
  return {
    stop,
    async set(light: Light) {
      stop();
      const mine = run;
      const to = gains(light);
      const was = beacon;
      beacon = light.beacon === true;
      if (reduced || was === beacon) return write(to);
      // Everything but the beacon is the same, so what is between both is the
      // same light with a part of it.
      const from = gains({ ...light, beacon: was });
      const began = performance.now();
      const step = async () => {
        if (mine !== run) return;
        const t = Math.min(1, (performance.now() - began) / 1000 / fadeSeconds);
        const way = t * t * (3 - 2 * t);
        await write({
          ...to,
          bloom: from.bloom + (to.bloom - from.bloom) * way,
        });
        if (t < 1 && mine === run)
          timer = setTimeout(() => void step().catch(() => {}), 16);
      };
      await step();
    },
  };
}
cameraLight.of = gains;
const fadeSeconds = 1.3 * seconds.turn;
