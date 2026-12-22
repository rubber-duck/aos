import { boxProjection } from "./projection.mjs";
import { palette } from "./cyber-glass.mjs";
import { pickControl } from "./navigation.mjs";
import { overlayLayout } from "./overlay-layout.mjs";

// A canvas lives on a vertical plane in its owner's local world. Its input
// regions are in canvas units and share the room camera's LookAt basis.
function project(scene, area, pane, viewport) {
  const [tx, ty, tz, yaw, pitch, h] = scene.view;
  if (pitch > 83) return [];
  const a = (yaw * Math.PI) / 180,
    b = (pitch * Math.PI) / 180;
  const scale = viewport.height / h,
    sa = Math.sin(a),
    ca = Math.cos(a),
    sb = Math.sin(b),
    cb = Math.cos(b);
  const x = area.x + pane.x - tx,
    y = area.elevation + pane.y + pane.height - ty,
    z = area.z + pane.z - tz;
  const left = viewport.width / 2 + scale * (ca * x - sa * z);
  const top = viewport.height / 2 + scale * (sb * (sa * x + ca * z) - cb * y);
  const slope = (sa * sb) / ca;
  const pixelsPerUnit = (scale * cb) / pane.units;
  const rect = (action, dx, dy, w, h) => {
    const width = w * scale * ca,
      height = h * scale * cb;
    return {
      action,
      address: area.address,
      x: left + dx * scale * ca,
      y: top + dy * scale * cb + slope * (dx * scale * ca + width / 2),
      width,
      height,
      slope,
    };
  };
  return [
    rect(`activate:${area.id}`, 0, 0, pane.width, pane.height),
    ...pane.controls.map((c) => ({
      ...rect(
        c.action,
        c.x / pane.units,
        c.y / pane.units,
        c.width / pane.units,
        c.height / pane.units,
      ),
      application: area.owner,
      ...(c.tip && { tip: c.tip }),
      ...(c.hover && {
        hover: c.hover.map((row) => ({
          ...row,
          top: row.top * pixelsPerUnit,
          height: row.height * pixelsPerUnit,
        })),
      }),
      ...(c.scroll && {
        scroll: {
          ...c.scroll,
          step: c.scroll.step * pixelsPerUnit,
          thumb: (c.scroll.thumb ?? 0) * pixelsPerUnit,
        },
      }),
    })),
  ];
}

export function applications(
  host,
  manager,
  allocation,
  loadApps,
  voice,
  shell,
  toggleStatus,
  services,
  access,
) {
  const root = "/apps";
  const { session, dirty } = services;
  const assistant = `${root}/assistant`;
  const surfaces = new Map();
  let viewport,
    scene,
    phase = voice ? "idle" : "unsupported",
    focused;
  async function spawn(name) {
    const grants = [allocation, access.requests, access.delegation];
    const address = `${root}/${name}`;
    const builds = await loadApps();
    const config = Object.hasOwn(session.applications, name)
      ? session.applications[name]
      : {};
    const options = { ...config.options, access: access.address };
    if (config.shell) {
      options.shell = shell.address;
      options.shellResource = shell.resource;
      grants.push(shell.edges);
    }
    if (config.attention) grants.push(shell.attention);
    if (config.routes) {
      options.services = services.address;
      options.server = services.alias;
      grants.push(services.refresh);
      if (config.routes.length) grants.push(services.remote);
    }
    const entry = await host.spawn(
      address,
      builds[name],
      {
        manager,
        reducedMotion: viewport.reducedMotion,
        ...options,
      },
      {
        grants,
        managedState:
          config.checkpoint && builds[name].id === session.apps[name]
            ? (update) =>
                host.call(
                  services.alias + "/session",
                  update ? "app.checkpoint" : "app.restore",
                  {
                    app: name,
                    ...(update
                      ? {
                          expectedVersion: update.expectedVersion,
                          value: update.value,
                        }
                      : {}),
                  },
                )
            : undefined,
      },
    );
    host.auth.access.restore();
    if (
      host.core({ op: "description", address }).description.messages[
        "access.changed"
      ]
    ) {
      entry.accessChanged = async () => {
        await host.call(entry.actor, "access.changed");
        services.invalidate(entry.actor);
      };
      // Read restored grants before layout. The first draw already includes
      // that state, so only later decisions need to invalidate the surface.
      await host.call(entry.actor, "access.changed");
    }
    return entry;
  }
  async function close(address) {
    surfaces.delete(address);
    const entry = host.entries.get(address);
    if (entry) await host.stop(entry);
  }
  async function toggle(group) {
    if (group === "assistant") {
      if (host.entries.has(assistant)) await close(assistant);
      else {
        await spawn("assistant");
        await layout(assistant);
      }
    } else if (
      Object.hasOwn(session.applications, group) ||
      group.startsWith("app/")
    ) {
      const name = group.replace(/^app\//, "");
      if (!Object.hasOwn(await loadApps(), name)) return;
      const address = `${root}/${name}`;
      if (host.entries.has(address)) {
        dirty.delete(address);
        await close(address);
        return;
      }
      const entry = await spawn(name);
      const record = await host.call(
        `${host.namespace}/_registry`,
        "registry.describe",
        { address: entry.actor.address },
      );
      if (record.description.messages["app.layout"])
        await layout(entry.actor.address);
      const area = (await snapshot()).subgrids.find(
        (a) => a.owner === entry.actor.address,
      );
      if (area) await shell.activate(area.address);
    }
  }
  async function layout(address) {
    const { surface } = await host.call(address, "app.layout", viewport);
    if (surface) surfaces.set(address, surface);
  }
  async function decorate(next) {
    const state = shell.snapshot();
    if ((next.grid.active ?? null) !== state.active)
      next = await host.call(manager, "screen.active", {
        address: state.active,
      });
    const controls = [...next.controls];
    const projectBox = boxProjection(
      viewport.width,
      viewport.height,
      next.view,
    );
    for (const area of next.subgrids) {
      const pane = surfaces.get(area.owner);
      if (pane?.address === area.address) {
        for (const plane of pane.planes ?? (pane.volumes ? [] : [pane]))
          controls.push(...project(next, area, plane, viewport));
        for (const {
          at: [x, y, z],
          size,
          shape,
          action,
          tip,
        } of pane.volumes ?? []) {
          const rect = projectBox(
            [area.x + x, area.elevation + y, area.z + z],
            size,
          );
          rect.volume.shape = shape;
          controls.push({
            ...rect,
            action,
            tip,
            address: area.address,
            application: area.owner,
          });
        }
      }
      if (area.owner === assistant) {
        const hit = controls.findLast((c) => c.address === area.address);
        if (hit) {
          hit.action = "assistant";
          hit.voice = true;
        }
      }
    }
    const overlay = overlayLayout(state, viewport);
    if (overlay.modal) controls.length = 0;
    controls.push(...overlay.controls);
    scene = { ...next, controls, voice: phase, overlay };
    shell.session.record(next, state.active);
    return scene;
  }
  function jump(area, hint) {
    if (!area) return { view: "world" };
    const pane = surfaces.get(area.owner);
    // Keep the focused canvas clear of the Shell on short landscape screens.
    const fit =
      pane?.address === area.address
        ? (pane.height * viewport.height) /
          Math.max(100, viewport.height - (pane.verticalMargin ?? 120))
        : 0;
    if (hint) {
      // Preserve the chosen viewpoint even if the actor later replaces its
      // hints. Refit a responsive pane around its new vertical midpoint.
      const [x, y, z] = hint.target;
      const delta =
        hint.paneHeight && pane?.address === area.address
          ? pane.height - hint.paneHeight
          : 0;
      return {
        address: area.address,
        pose: [
          area.x + x,
          area.elevation + y + delta / 2,
          area.z + z,
          hint.yaw,
          hint.pitch,
          Math.max(
            3,
            hint.height + delta,
            pane && hint.width <= pane.width + 1 ? fit : 0,
            (hint.width * viewport.height) / viewport.width,
          ),
        ],
      };
    }
    if (pane?.address !== area.address) return { address: area.address };
    return {
      address: area.address,
      pose: [
        area.x + pane.x + pane.width / 2,
        area.elevation + pane.y + pane.height / 2,
        area.z + pane.z,
        5,
        6,
        Math.max(
          pane.height + 2.25,
          fit,
          ((pane.width + 1) * viewport.height) / viewport.width,
        ),
      ],
    };
  }
  async function applyAction(owner, result) {
    if (result?.surface) surfaces.set(owner, result.surface);
  }
  const snapshot = () => host.call(manager, "screen.snapshot");
  return async function screen(name, payload) {
    if (name === "screen.hint") {
      const { hover } = payload;
      const target = scene.controls.find(
        (c) =>
          c.address === hover?.address &&
          c.action === hover?.action &&
          c.hover?.some((r) => r.id === hover.id),
      );
      const previous = scene.controls.find((c) =>
        c.hover?.some((r) => r.inline),
      );
      for (const owner of new Set([
        previous?.application,
        target?.application,
      ])) {
        if (!owner) continue;
        const result = await host.call(
          owner,
          "app.hover",
          owner === target?.application ? hover : {},
        );
        await applyAction(owner, result);
      }
      if (previous || target) await decorate(await snapshot());
      const { label, x, y } = payload;
      if (!label || scene.overlay.modal || scene.overlay.menu) return scene;
      const overlay = { ...scene.overlay, parts: [...scene.overlay.parts] };
      const text = Array.from(label)
        .slice(0, Math.floor((viewport.width - 32) / 7.56))
        .join("");
      const w = text.length * 7.56 + 20;
      const left = Math.max(6, Math.min(viewport.width - w - 6, x - 12));
      const top = y < 50 ? y + 22 : y - 43;
      overlay.parts.push(
        {
          x: left,
          y: top,
          w,
          h: 30,
          color: palette.page,
          layer: 100,
          finish: "dialog",
        },
        {
          x: left + 10,
          y: top + 7,
          label: text,
          size: 14,
          color: palette.text,
          layer: 101,
        },
      );
      overlay.hint = { text, left, top };
      return { ...scene, overlay };
    }
    if (name === "screen.snapshot") {
      const batch = [...dirty];
      dirty.clear();
      for (const [owner, id] of batch) {
        const entry = host.entries.get(owner);
        if (entry?.actor.id !== id) continue;
        if (entry.rendering) {
          const record = host.core({ op: "description", address: owner });
          if (record.description.messages["app.layout"]) {
            try {
              await layout(owner);
            } catch (e) {
              console.warn("Package layout failed", e);
            }
          }
        } else if (surfaces.has(owner))
          await applyAction(
            owner,
            await host.call(entry.actor, "app.refresh", {
              active: surfaces.get(owner).address === shell.snapshot().active,
            }),
          );
      }
    }
    if (name === "screen.reposition") {
      const { address, x, z } = payload;
      const target = scene.controls.find(
        (c) => c.shelf && c.address === address,
      );
      if (
        target &&
        !shell.snapshot().dialog &&
        !scene.overlay.menu &&
        host.entries.get(address)?.ownerId
      ) {
        try {
          const moved = await host.call(address, name, { x, z });
          if (moved.x !== target.shelf.x || moved.z !== target.shelf.z)
            focused = undefined;
        } catch (error) {
          // A release can be ahead of this gesture in the instance mailbox.
          if (host.entries.get(address)?.ownerId) throw error;
        }
      }
      return decorate(await snapshot());
    }
    if (name === "screen.scroll") {
      // Only a published region on this exact instance can receive input.
      // A late drag after a tab switch or application close is harmless.
      const target = scene.controls.find(
        (c) =>
          c.scroll &&
          c.address === payload.address &&
          c.scroll.id === payload.id,
      );
      if (target && !shell.snapshot().dialog) {
        await shell.activate(target.address);
        const { surface } = await host.call(
          target.application,
          "app.scroll",
          payload,
        );
        surfaces.set(target.application, surface);
      }
      return decorate(await snapshot());
    }
    if (name === "screen.input" || name === "screen.key") {
      const response = await shell.input(payload, name === "screen.key");
      if (response) await applyAction(response.owner, response.result);
      return {
        ...(await decorate(await snapshot())),
        submitted: response?.result.submitted === true,
      };
    }
    if (name === "world.info") return host.call(manager, name, payload);
    if (name === "screen.level" || name === "screen.voice") {
      if (name === "screen.voice") phase = payload.phase;
      if (host.entries.has(assistant))
        await host.call(assistant, name, payload);
      return name === "screen.level" ? {} : decorate(await snapshot());
    }
    if (name === "screen.layout") {
      const first = !viewport;
      viewport = payload;
      services.reducedMotion = viewport.reducedMotion;
      const { width, height, reducedMotion } = payload;
      const saved = first && shell.session.saved;
      let next = await host.call(manager, name, {
        width,
        height,
        bloom: saved?.bloom ?? payload.bloom,
        restore: saved || undefined,
        reducedMotion,
      });
      const launch = payload.launch || session.launch;
      if (saved) {
        // Validate requested and saved built-ins before per-app recovery
        // can skip a launch or turn a build mismatch into a warning.
        if (payload.launch || saved.apps.some((app) => !app.build))
          await loadApps();
        await shell.session.restore(toggle);
        next = await snapshot();
        const [name, index] = saved.active ?? [];
        const area = next.subgrids.filter((a) => a.owner === root + "/" + name)[
          index
        ];
        await shell.activate(area?.address ?? null);
      } else if (first && launch) {
        await toggle(launch);
        next = await snapshot();
        // Frame a configured launch once. Activation never moves the camera.
        const frame = session.applications[launch]?.frame;
        if (frame) {
          const area = next.subgrids.find(
            (a) => a.owner === root + "/" + launch,
          );
          if (area) {
            const hint =
              typeof frame === "string"
                ? shell.viewpoint(area.address, frame)
                : undefined;
            focused = { address: area.address, hint };
            next = await host.call(manager, "screen.view", jump(area, hint));
          }
        }
      } else if (!first) {
        for (const address of surfaces.keys()) await layout(address);
        const area = next.subgrids.find((a) => a.address === focused?.address);
        if (area)
          next = await host.call(
            manager,
            "screen.view",
            jump(area, focused.hint),
          );
      }
      return decorate(next);
    }
    if (
      scene?.overlay.modal &&
      ["screen.toggle", "screen.navigate", "screen.view"].includes(name)
    )
      return decorate(await snapshot());
    if (name === "screen.toggle") {
      if (payload.group === "status") await toggleStatus();
      else {
        await toggle(payload.group);
        focused = undefined;
      }
      return decorate(await snapshot());
    }
    if (name === "screen.press" || name === "screen.dismiss") {
      // A background notice may change the overlay while a world or tray
      // press is queued. Re-pick its exact instance and action below.
      if (
        !payload.hit &&
        !shell.current(payload.revision ?? scene.overlay.revision)
      )
        return decorate(await snapshot());
      const target =
        name === "screen.dismiss"
          ? scene.controls.findLast(
              (c) => c.anchor === "dialog" && c.action === "dismiss",
            )
          : pickControl(scene.controls, payload.x, payload.y);
      if (
        payload.hit &&
        (shell.snapshot().dialog ||
          target?.action !== payload.hit.action ||
          (payload.hit.tray
            ? target?.tray !== payload.hit.tray
            : target?.overlay || target?.address !== payload.hit.address))
      )
        return decorate(await snapshot());
      if (target?.overlay) {
        const result = await shell.dispatch(target);
        if (result?.hint && target.owner === shell.address) {
          const area = scene.subgrids.find(
            (a) => a.address === result.instance,
          );
          if (area) {
            focused = {
              address: area.address,
              hint: {
                ...result.hint,
                paneHeight: surfaces.get(area.owner)?.height,
              },
            };
            return decorate(
              await host.call(manager, "screen.view", jump(area, result.hint)),
            );
          }
        }
        await applyAction(target.owner, result);
        return decorate(await snapshot());
      }
      if (
        scene.overlay.modal ||
        shell.dismissMenu() ||
        name === "screen.dismiss"
      )
        return decorate(await snapshot());
      if ((target?.address ?? null) !== scene.overlay.active)
        await shell.activate(target?.address ?? null);
      if (target?.application && (!target.scroll || target.scroll.click)) {
        const result = await host.call(target.application, "app.press", {
          action: target.action,
        });
        await applyAction(target.application, result);
        return decorate(await snapshot());
      }
      return decorate(await snapshot());
    }
    if (name === "screen.view" && payload.address) {
      const area = scene.subgrids.find((a) => a.address === payload.address);
      focused = area ? { address: area.address } : undefined;
      payload = jump(area);
    } else if (name === "screen.navigate" || name === "screen.view")
      focused = undefined;
    return decorate(await host.call(manager, name, payload));
  };
}
