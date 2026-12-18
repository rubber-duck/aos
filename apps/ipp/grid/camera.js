// Free orbit. A preset or focus jump writes a single pose.
const rad = Math.PI / 180;
const clamp = (n, low, high) => Math.min(high, Math.max(low, n));

export function pose(width, height, settings) {
  if (settings.pose) return settings.pose;
  const portrait = width < height;
  if (settings.view === "plan")
    return [0, 0, 0, 0, 89.99, Math.max(28, (38 * height) / width)];
  return [
    portrait ? 0 : 0.75,
    portrait ? 1 : 0.65,
    0,
    portrait ? 14 : 17,
    portrait ? 39 : 24,
    Math.max(17, (32 * height) / width),
  ];
}

export function navigate(width, height, settings, delta) {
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

export function cameraAt([x, y, z, yaw, pitch, orthoHeight]) {
  const a = yaw * rad,
    b = pitch * rad;
  const lookAt = [x, y, z];
  const position = [
    Math.sin(a) * Math.cos(b),
    Math.sin(b),
    Math.cos(a) * Math.cos(b),
  ].map((n, i) => lookAt[i] + n * 70);
  return { position, lookAt, orthoHeight, near: 0.1, far: 200 };
}

// Retain the same bound IPP camera. Direct gestures write one tiny batch.
// Preset flights are sampled by IPP's animation system in the renderer worker.
export function cameraMotion(world, contract, target, reduced) {
  const { Camera, LookAt, Transform, Entity, encodeAnimationClip } = contract;
  const fields = [
    [Transform, "x", Transform.setX],
    [Transform, "y", Transform.setY],
    [Transform, "z", Transform.setZ],
    [LookAt, "point_x", LookAt.setPoint_x],
    [LookAt, "point_y", LookAt.setPoint_y],
    [LookAt, "point_z", LookAt.setPoint_z],
    [Camera, "ortho_height", Camera.setOrtho_height],
  ];
  const values = (p) => {
    const c = cameraAt(p);
    return [...c.position, ...c.lookAt, c.orthoHeight];
  };
  let flight;
  async function stop() {
    if (!flight) return;
    await world.deleteAnimationController(flight.controller);
    await world.releaseAsset(flight.clip);
    flight = undefined;
  }
  async function move(from, to, animate) {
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
        value: { kind: "f32", value: sample[i] },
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
