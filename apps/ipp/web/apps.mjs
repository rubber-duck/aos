import { connection } from "./connection.mjs";
import { palette } from "./cyber-glass.mjs";
import { lightOf } from "./light.mjs";
import { pickControl } from "./navigation.mjs";
import { needsServer, overlayLayout } from "./overlay-layout.mjs";
import { boxProjection, planeProjection } from "./projection.mjs";
import { drawMarks } from "./screen-marks.mjs";
import { schemes } from "./schemes.mjs";
import { cut, widthOf } from "./semantics.mjs";
import { berthBeside, poseWith } from "./assistant.ts";
import { sideRoom } from "./side-panel.mjs";

// Input regions are in canvas units on a plane in their owner's local world.
function project(scene, area, pane, viewport) {
  const plane = planeProjection(viewport, scene.view, area, pane);
  if (!plane) return [];
  const { rect, scale } = plane;
  const place = (action, region) => ({
    action,
    address: area.address,
    ...rect(region),
  });
  const { units, width, height } = pane;
  return [
    place(`activate:${area.id}`, {
      x: 0,
      y: 0,
      width: width * units,
      height: height * units,
    }),
    ...pane.controls.map((c) => ({
      ...place(c.action, c),
      application: area.owner,
      ...(c.tip && { tip: c.tip }),
      ...(c.press && { press: c.press }),
      ...(c.keeps && { keeps: true }),
      ...(c.hover && {
        hover: c.hover.map((row) => ({
          ...row,
          top: row.top * scale,
          height: row.height * scale,
        })),
      }),
      ...(c.select && {
        select: { id: c.select, width: c.width, height: c.height },
      }),
      ...(c.scroll && {
        scroll: {
          ...c.scroll,
          step: c.scroll.step * scale,
          thumb: (c.scroll.thumb ?? 0) * scale,
        },
      }),
    })),
  ];
}

const finite = (...values) => values.every(Number.isFinite);
const point = (at) => Array.isArray(at) && at.length === 3 && finite(...at);
// Applications are programs of their own. Refuse a surface that the Shell could
// not place or press, before every later picture has to measure it.
function checked(surface) {
  const { volumes = [], view } = surface;
  const { planes = surface.volumes ? [] : [surface] } = surface;
  const region = (r) => finite(r?.x, r?.y, r?.width, r?.height);
  const good =
    region(surface) &&
    finite(surface.z) &&
    Array.isArray(planes) &&
    planes.every(
      (p) =>
        region(p) &&
        finite(p.z, p.units) &&
        Array.isArray(p.controls) &&
        p.controls.every((c) => region(c) && typeof c.action === "string"),
    ) &&
    Array.isArray(volumes) &&
    volumes.every((v) => point(v?.at) && point(v.size)) &&
    (!view ||
      (point(view.target) &&
        finite(view.yaw, view.pitch, view.width, view.height)));
  if (!good) throw Error("Invalid surface");
  return surface;
}
/** The light that the page says it has, and the colors that it can change to. */
const lightFor = ({ bloom, neon, beacon, room, glow, scheme, at }) => ({
  bloom: bloom !== false,
  ...lightOf({ neon: neon === true, beacon, room, glow }),
  ...{ scheme, at },
  // A client without schemes has nothing to choose from.
  schemes: scheme
    ? Object.entries(schemes).map(([id, s]) => [id, s.title])
    : [],
});
const unopened = "Could not open",
  undrawn = "Could not be drawn",
  undone = "That did not work";

export function applications(
  host,
  manager,
  allocation,
  loadApps,
  voice,
  shell,
  services,
  access,
  view,
  stages,
  agents,
  openAccess,
  enter,
  senses,
) {
  const root = "/apps";
  const { session, dirty } = services;
  // What each application draws, by the address of its Area.
  const surfaces = new Map();
  // An application can only say what is on its own floor.
  const surfaceOf = (area) => {
    const surface = surfaces.get(`${area.owner} ${area.address}`);
    return surface && { ...surface, owner: area.owner };
  };
  const drawing = (owner) =>
    [...surfaces].filter(([key]) => key.startsWith(`${owner} `));
  function forget(owner) {
    for (const [key] of drawing(owner)) surfaces.delete(key);
  }
  // The host has seen that it ended by itself. Its floor stays until the user
  // closes it.
  const crashed = (owner) => !!host.entries.get(owner)?.failure;
  const floorsOf = (entry) =>
    [...host.entries.values()]
      .filter(({ ownerId }) => ownerId === entry.actor.id)
      .map(({ actor }) => actor.address);
  function report(source, text) {
    void host
      .call("/apps/notifications", "notifications.post", { source, text })
      .catch((error) => console.warn("Could not report", error));
  }
  // An error in one application stays with it and is said in a notice. The
  // World, the others and what the user is writing go on.
  async function contain(owner, text, work) {
    try {
      return await work();
    } catch (error) {
      console.warn(`${owner}: ${text}`, error);
      if (owner === stand) return loseStages(error);
      // The floor of one that has crashed says so itself.
      if (
        text !== unopened &&
        crashed(owner) &&
        floorsOf(host.entries.get(owner)).length
      )
        return;
      // It can have closed meanwhile, and then nothing is missing.
      if (text === unopened || host.entries.has(owner)) report(owner, text);
    }
  }
  /** Send a message to an application that answers with what it drew. */
  async function draw(to, type, payload) {
    const result = await host.call(to, type, payload);
    await applyAction(to.address ?? to, result);
    return result;
  }
  const ask = (to, type, payload, text = undone) =>
    contain(to.address ?? to, text, () => draw(to, type, payload));
  // How the user has set the light. The page says it, and its panel shows it.
  let shownLight;
  let viewport,
    scene,
    phase = voice ? "idle" : "unsupported",
    moved = -Infinity,
    focused,
    // The application whose window is under the pointer.
    touching,
    // How much of the screen's width a panel covered when something was framed
    // last, and where the assistant was beside it, if it was there already.
    aimed = { covers: 0 },
    // Where the assistant is in the World.
    berth,
    // What is still to open. The Shell arrives empty.
    waiting = [],
    // Where the camera was last time. It starts in the World's home view,
    // which the loading screen shows too, and flies there from it.
    lastView;
  async function spawn(name, own) {
    const grants = [allocation, access.requests, access.delegation];
    const address = `${root}/${name}`;
    const builds = await loadApps();
    const config =
      own ??
      (Object.hasOwn(session.applications, name)
        ? session.applications[name]
        : {});
    const options = { ...config.options, access: access.address };
    if (config.shell) {
      options.shell = shell.address;
      options.shellResource = shell.resource;
      grants.push(shell.edges);
    }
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
    const entry = host.entries.get(address);
    try {
      if (entry && crashed(address)) await clear(entry);
      else if (entry) await host.stop(entry);
    } finally {
      forget(address);
      // One that broke down leaves its floors behind.
      for (const { actor, ownerId, state } of [...host.entries.values()])
        if (ownerId && state.owner === address && !host.entries.has(address))
          await host.call(actor, "world.release");
    }
  }
  /** Take away what an application left behind that cannot do it any more. */
  async function clear(entry) {
    await Promise.allSettled(
      floorsOf(entry).map(async (area) => {
        const { foldSeconds } = await host.call(area, "world.configure", {
          folded: true,
        });
        await new Promise((done) => setTimeout(done, 1000 * foldSeconds));
        await host.call(area, "world.release");
      }),
    );
    // It says once more that it has crashed.
    await host.stop(entry).catch(() => {});
  }
  async function open(name) {
    if (!Object.hasOwn(await loadApps(), name)) return;
    const address = `${root}/${name}`;
    if (host.entries.has(address)) return;
    try {
      await spawn(name);
    } catch (error) {
      // It can have asked for a floor before it failed.
      if (!host.entries.has(address)) await close(address);
      throw error;
    }
    const record = await host.call(
      `${host.namespace}/_registry`,
      "registry.describe",
      { address },
    );
    if (record.description.messages["app.layout"])
      await draw(address, "app.layout", viewport);
    const area = (await snapshot()).areas.find((a) => a.owner === address);
    if (area) await shell.activate(area.address);
  }
  /** Open an application, or say that it does not. */
  async function start(name) {
    // Without the right files no application can open.
    await loadApps();
    await contain(`${root}/${name}`, unopened, () => open(name));
  }
  const launchable = (name) =>
    Object.hasOwn(session.applications, name) || name?.startsWith("app/");
  async function toggle(group) {
    if (!launchable(group)) return;
    const name = group.replace(/^app\//, "");
    const address = `${root}/${name}`;
    if (!host.entries.has(address)) return lost() ? undefined : start(name);
    if (!Object.hasOwn(await loadApps(), name)) return;
    dirty.delete(address);
    await contain(address, "Could not close", () => close(address));
  }
  async function openFirst(name) {
    await start(name.replace(/^app\//, ""));
    // Frame a configured launch once. Activation never moves the camera.
    const frame = session.applications[name]?.frame;
    if (!frame) return;
    const area = (await snapshot()).areas.find(
      (a) => a.owner === root + "/" + name,
    );
    if (!area) return;
    const hint =
      typeof frame === "string"
        ? shell.viewpoint(area.address, frame)
        : undefined;
    focused = { address: area.address, hint };
    return host.call(manager, "screen.view", jump(area, hint));
  }
  // One step per application, so that each appears as soon as it is ready.
  function startup(saved, requested) {
    const launch = requested || session.launch;
    if (!saved) return launchable(launch) ? [() => openFirst(launch)] : [];
    const steps = saved.apps.map(
      (app) => () => shell.session.restore(app, open),
    );
    // Validate requested and saved built-ins before per-app recovery
    // can skip a launch or turn a build mismatch into a warning.
    if (requested || saved.apps.some((app) => !app.build)) {
      const [first] = steps;
      steps[0] = async () => {
        await loadApps();
        await first?.();
      };
    }
    if (saved.active)
      steps.push(async () => {
        const [name, index] = saved.active;
        const area = (await snapshot()).areas.filter(
          (a) => a.owner === root + "/" + name,
        )[index];
        await shell.activate(area?.address ?? null);
      });
    return steps;
  }
  async function openNext() {
    enter(tellFloors);
    if (lastView) await host.call(manager, "screen.view", lastView);
    lastView = undefined;
    const next = await waiting[0]?.();
    waiting.shift();
    if (!waiting.length) {
      shell.session.opened();
      stages.opened();
      if (stages.busy) stages.repaint();
    }
    return next;
  }
  const layout = (address) => ask(address, "app.layout", viewport, undrawn);
  // One application of the Shell draws every Stage that stands on the grid. It
  // starts with the first one, after the World has opened.
  const stand = `${root}/stages`;
  // The one that knows how large the screen is.
  let fitted;
  // Laying out a large graph takes a while. The camera and the rest of the
  // Shell do not wait for it, and the picture follows when it is ready.
  let placing = false;
  async function placeStages() {
    if (placing || waiting.length) return;
    if (!stages.busy && !host.entries.has(stand)) return;
    placing = true;
    const changed = await contain(stand, undrawn, showStages);
    placing = false;
    if (changed || stages.busy) stages.repaint();
  }
  /** Whether there was anything new to draw. */
  async function showStages() {
    if (crashed(stand)) throw host.entries.get(stand).failure;
    if (!host.entries.has(stand)) await spawn("stages", { shell: true });
    const { id } = host.entries.get(stand).actor;
    const { areas } = await snapshot();
    const { floor, agent } = inChat();
    const news = stages.news(id, (stage) => {
      const { near } = stage;
      const about =
        (near !== undefined && view.locate(near).area) ||
        areas.find((a) => a.address === shell.snapshot().active);
      return {
        beside: about && { x: about.x + about.width + 1, z: about.z },
        owner: agentOf(stage.agent) === agent ? floor : undefined,
      };
    });
    if (!news.length) return false;
    if (fitted !== id) await draw(stand, "app.layout", viewport);
    fitted = id;
    const refused = new Set();
    for (const { type, payload } of news) {
      const { stage, gone } = payload;
      const name = gone ?? stage.address ?? stage;
      if (refused.has(name)) continue;
      try {
        await host.call(stand, type, payload);
      } catch (error) {
        if (/timed out/.test(error)) throw error;
        if (gone) console.warn(`Could not put away ${gone}`, error);
        else {
          // It may not even fit into a message. The others still arrive.
          refused.add(name);
          stages.refused(name, error);
          await host.call(stand, "stage.show", { gone: name });
        }
      }
    }
    await draw(stand, "app.refresh", {});
    return true;
  }
  // Without that application no Stage can be drawn. It starts again with the
  // next change, so do not wait for one that may never answer.
  async function loseStages(error) {
    stages.lost(
      crashed(stand)
        ? "What draws it has stopped. Its next change starts that again."
        : error,
    );
    host.entries.get(stand)?.worker?.terminate();
    await close(stand).catch(() => {});
    return true;
  }
  // The conversation in front. Only the application that has all of them can
  // say so. Any other could claim to show one.
  const chat = `${root}/chat`;
  function currentAgent({ about } = shell.snapshot()) {
    return about?.by === chat ? about.agent : undefined;
  }
  // The same, also while something else is active, and the floor it is on.
  function inChat() {
    for (const [address, { ownerId, state }] of host.entries)
      if (ownerId && state.owner === chat) {
        const agent = shell.agentOn(address);
        if (agent) return { floor: address, agent };
      }
    return {};
  }
  // The path of an agent here or on the server, or of the agent that opened
  // the application which asks.
  function agentOf(address) {
    if (address.startsWith(`${root}/`))
      return host.entries.get(address)?.opener;
    return address
      .replace(`${services.alias}/`, "/local/")
      .replace(/^\/local\//, "");
  }
  /**
   * Tell the World which floors belong to Chat, because their agent is in front
   * there, and which are all that is left of an application.
   */
  let known;
  async function tellFloors() {
    const { agent } = inChat();
    const opener = (path) => (path && path === agent ? chat : undefined);
    const floors = [];
    for (const [address, entry] of host.entries) {
      if (entry.ownerId && entry.state.owner === stand) {
        const stage = stages.at(address);
        floors.push({
          address,
          opener: opener(stage && agentOf(stage.agent)),
          // The Shell clears these away itself and shows cards in their place.
          broken: false,
        });
      } else if (address.startsWith(`${root}/`) && address !== stand)
        floors.push({
          address,
          opener: opener(entry.opener),
          broken: crashed(address),
        });
    }
    const next = JSON.stringify(floors);
    if (next === known) return;
    known = next;
    try {
      return await host.call(manager, "screen.floors", { floors });
    } catch (error) {
      if (known === next) known = undefined;
      throw error;
    }
  }
  /** How the user answered what does not wait any more, if so. */
  const answerTo = (id) => access.decided(id) ?? stages.answered(id);
  const lost = () => connection.current.state === "lost";
  /** Without the server, a press on this application's window does nothing. */
  function rests({ owner }) {
    if (!lost()) return false;
    const entry = host.entries.get(owner);
    const { routes } =
      session.applications[owner?.slice(root.length + 1)] ?? {};
    return owner === stand || !!routes?.length || !!entry?.rendering;
  }
  /** What the Shell's own lists show. */
  function lists(state) {
    const items = stages.waiting();
    const asks = new Map();
    for (const item of items)
      asks.set(
        agentOf(item.agent),
        item.request ? "Asks for access" : `Asks: ${item.title}`,
      );
    const windows = state.windows
      .map((window) => {
        const owner = host.entries.get(window.address)?.state.owner;
        if (crashed(owner))
          window = { ...window, title: `${window.title} (crashed)` };
        const stage = owner === stand ? stages.at(window.address) : undefined;
        return stage
          ? {
              ...window,
              owner,
              title: stage.title,
              agent: agentOf(stage.agent),
            }
          : { ...window, owner, agent: host.entries.get(owner)?.opener };
      })
      // Its conversations are in the list themselves.
      .filter(({ owner }) => owner !== chat || !agents.available);
    const list = agents.list({
      windows,
      asks,
      current: currentAgent(),
      open: state.menu === "agents",
    });
    return {
      ...state,
      agents: { ...list, available: agents.available },
      waiting: { count: items.length, open: stages.open },
      light: shownLight,
      lost: lost() && {
        since: connection.current.since,
        ...Object.fromEntries(
          ["input", "side"].map((layout) => [
            layout,
            state.widgets.some(
              (w) => w.layout === layout && rests({ owner: w.owner.address }),
            ),
          ]),
        ),
      },
    };
  }
  async function decorate(next) {
    const state = lists(shell.snapshot());
    // The message line, the light and the voice go by the same answer.
    const front = currentAgent(state);
    voice?.faces(front);
    next = (await tellFloors()) ?? next;
    if ((next.grid.active ?? null) !== state.active) {
      stages.left(next.grid.active);
      next = await host.call(manager, "screen.active", {
        address: state.active,
      });
    }
    const overlay = overlayLayout(state, viewport);
    const { covers = 0, elements, over = 0 } = overlay.side ?? {};
    berth = next.grid.berth;
    // What the Shell has framed stays in the middle of what is free, also if its
    // panel comes only now that it is in front, or the assistant beside it.
    const framed =
      focused?.address === state.active &&
      next.areas.find((a) => a.address === state.active);
    if (framed) {
      const comes = berth?.of === framed.address && !aimed.met;
      const beside = comes && berth.x - framed.x;
      if (covers !== aimed.covers || (comes && beside !== aimed.beside))
        next = await host.call(
          manager,
          "screen.view",
          jump(framed, focused.hint),
        );
      else if (comes) aimed.met = true;
    }
    const controls = [...next.controls];
    const resting = [];
    const projectBox = boxProjection(
      viewport.width,
      viewport.height,
      next.view,
    );
    // What has the focus stands higher, with everything on it.
    const areas = next.areas.map((area) => ({
      ...area,
      elevation: area.elevation + next.raised[area.address],
    }));
    for (const area of areas) {
      const pane = surfaceOf(area);
      if (pane && !crashed(area.owner)) {
        const { seen } = pane;
        const still = rests(area);
        for (const plane of pane.planes ?? (pane.volumes ? [] : [pane])) {
          const { x, y, z, width, height } = plane;
          if (still)
            resting.push({
              id: `${area.address} ${resting.length}`,
              area: area.address,
              low: [x, y, z],
              high: [x + width, y + height, z],
            });
          for (const c of project(next, area, plane, viewport))
            if (!still || c.scroll || c.action === `activate:${area.id}`)
              controls.push({ ...c, seen });
        }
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
            seen,
            address: area.address,
            application: area.owner,
          });
        }
      }
    }
    voice?.mark(overlay);
    if (overlay.modal) controls.length = 0;
    const seen = {
      areas,
      surfaceOf,
      stageOf(area) {
        if (area.owner !== stand) return;
        const stage = stages.at(area.address);
        const nodes = stages.describe(area.address, surfaceOf(area));
        return stage && { ...stage, nodes };
      },
      camera: next.view,
      active: state.active,
      modal: !!overlay.modal,
      viewport,
      controls,
      ...(elements && {
        side: { area: state.active, owner: overlay.side.owner, elements },
      }),
    };
    delete overlay.side;
    view.update(seen);
    const line = overlay.controls.find((c) => c.editor);
    const cards = overlay.modal ? undefined : addCards(overlay);
    controls.push(...overlay.controls);
    if (cards) view.update({ ...seen, cards: cards.list });
    senses.update({
      camera: next.view,
      viewport,
      line,
      areas,
      resting,
      agentOf,
      front,
      berth,
      chat: next.areas.find((a) => a.owner === chat),
      lost: lost(),
      items: stages.waiting().map(({ id, agent, floor }) => ({
        ...{ id, floor, owner: agent, agent: agentOf(agent) },
      })),
      button: overlay.controls.find((c) => c.action === "menu:waiting"),
      answerTo,
    });
    overlay.parts.push(...senses.lights);
    if (cards) {
      const who = view.by && agents.nameOf(agentOf(view.by));
      drawMarks(overlay, view.marks(), viewport, {
        base: Math.max(over, cards.parts.length ? 8 : 0),
        read: senses.cards,
        who,
      });
      overlay.parts.unshift(...cards.parts);
    }
    scene = {
      ...next,
      controls,
      voice: phase,
      overlay,
      senses: senses.told,
      opening: waiting.length > 0,
    };
    shell.session.record(next, state.active);
    return scene;
  }
  // Cards lie over the applications and under every menu and notice.
  function addCards(overlay) {
    const cards = stages.cards(viewport, overlay, view.place);
    if (!cards.parts.length) return cards;
    for (const part of overlay.parts) part.layer += 12;
    const composer = overlay.controls.find((c) => c.editor);
    if (composer) composer.editorLayer += 12;
    if (stages.editing && composer) {
      // There is one keyboard. While a card has it, the input line waits.
      const size = composer.height >= 54 ? 18 : 16;
      const room = composer.width - 20;
      overlay.parts.push({
        x: composer.x + 10,
        y: composer.y + (composer.height - size) / 2 - 1,
        label: cut(composer.editor.placeholder, { size }, room),
        size,
        color: palette.neutral,
        layer: composer.editorLayer,
      });
      delete composer.editor;
      for (const c of overlay.controls)
        if (c.inputAction) {
          delete c.inputAction;
          c.action = "compose";
        }
    }
    overlay.editing = !!stages.editing;
    overlay.cards = [cards.parts, stages.editing];
    overlay.controls.unshift(...cards.controls);
    return cards;
  }
  /** How to look at an Area, in what its panel leaves of the screen. */
  function jump(area, hint) {
    if (!area) return { view: "world" };
    const side = shell
      .snapshot()
      .widgets.find((w) => w.layout === "side" && w.open);
    const covers =
      side && shell.snapshot().active === area.address
        ? viewport.side.covers
        : 0;
    const met = berth?.of === area.address;
    // The view has room for it from the start, so nothing moves below the
    // pointer when it comes.
    const guest = met ? berth : area.owner === chat ? berthBeside(area) : null;
    aimed = { covers, met, beside: guest ? guest.x - area.x : undefined };
    const free = viewport.width - covers;
    const pane = surfaceOf(area);
    const aim = (x, y, z, yaw, pitch, height) => {
      // The camera moves to the side by half of what is covered.
      const aside = (covers / 2) * (height / viewport.height);
      const turn = (yaw * Math.PI) / 180;
      const pose = [
        ...[x - aside * Math.cos(turn), y, z + aside * Math.sin(turn)],
        ...[yaw, pitch, height],
      ];
      return pane && guest
        ? poseWith(pose, { berth: guest, floor: area, pane, viewport, covers })
        : pose;
    };
    hint ??= pane?.view;
    // Keep the focused canvas clear of the Shell on short landscape screens.
    const fit = pane
      ? (pane.height * viewport.height) /
        Math.max(100, viewport.height - (pane.verticalMargin ?? 120))
      : 0;
    if (hint) {
      // Preserve the chosen viewpoint even if the actor later replaces its
      // hints. Refit a responsive pane around its new vertical midpoint.
      const [x, y, z] = hint.target;
      const delta = hint.paneHeight && pane ? pane.height - hint.paneHeight : 0;
      return {
        address: area.address,
        pose: aim(
          area.x + x,
          area.elevation + y + delta / 2,
          area.z + z,
          hint.yaw,
          hint.pitch,
          Math.max(
            3,
            hint.height + delta,
            pane && hint.width <= pane.width + 1 ? fit : 0,
            (hint.width * viewport.height) / free,
          ),
        ),
      };
    }
    if (!pane) return { address: area.address };
    return {
      address: area.address,
      pose: aim(
        area.x + pane.x + pane.width / 2,
        area.elevation + pane.y + pane.height / 2,
        area.z + pane.z,
        5,
        6,
        Math.max(
          pane.height + 2.25,
          fit,
          ((pane.width + 1) * viewport.height) / free,
        ),
      ),
    };
  }
  async function fly(area) {
    await shell.activate(area.address);
    focused = { address: area.address };
    const { active } = shell.snapshot();
    return host.call(manager, "screen.view", {
      ...jump(area),
      // The focus flies along with the camera.
      ...(active === area.address && { active }),
    });
  }
  /** Bring Chat to the front, on one conversation or one of its pages. */
  async function openChat(payload) {
    if (crashed(chat)) await close(chat);
    if (!host.entries.has(chat)) await start("chat");
    if (!host.entries.has(chat)) return;
    await ask(chat, "app.open", payload);
    const area = (await snapshot()).areas.find((a) => a.owner === chat);
    if (area) return fly(area);
  }
  /** A press on something the Shell itself drew. */
  async function shellAction(action) {
    if (lost() && needsServer(action)) return;
    const at = action.indexOf(":");
    const [verb, name] = [action.slice(0, at), action.slice(at + 1)];
    if (action === "menu:waiting") return stages.toggle();
    if (verb === "menu") return shell.toggleMenu(name);
    if (action === "agents:more") return shell.nextPage();
    if (!action) return;
    if (verb === "close") {
      const stage = stages.at(name);
      const owner = host.entries.get(name)?.state.owner;
      if (stage) return stages.act(stage.address, { event: "close" });
      if (owner && host.entries.get(owner)?.build)
        await contain(owner, "Could not close", () => close(owner));
      return;
    }
    shell.dismissMenu();
    if (action === "agents:access") return openAccess();
    if (action === "agents:new") return openChat({ view: "new" });
    if (action === "agents:all") return openChat({ view: "chats" });
    if (verb === "agent") return openChat({ agent: name });
    const { areas } = await snapshot();
    if (verb === "window") {
      const area = areas.find((a) => a.address === name);
      if (area) return fly(area);
    }
    if (verb === "viewpoint") {
      const { active } = shell.snapshot();
      const hint = shell.viewpoint(active, name);
      const area = areas.find((a) => a.address === active);
      if (!hint || !area) return;
      focused = {
        address: active,
        hint: { ...hint, paneHeight: surfaceOf(area)?.height },
      };
      return host.call(manager, "screen.view", jump(area, hint));
    }
  }
  /** Look at an area as before, now that it has another size. */
  async function refit(address) {
    const area = (await snapshot()).areas.find((a) => a.address === address);
    if (!area || focused?.address !== address) return;
    const { hint } = focused;
    const paneHeight = surfaceOf(area)?.height;
    const now = hint && shell.viewpoint(address, hint.id);
    if (now) focused = { address, hint: { ...now, paneHeight } };
    await host.call(manager, "screen.view", jump(area, focused.hint));
  }
  async function applyAction(owner, result) {
    for (const surface of result?.surfaces ?? [result?.surface]) {
      if (!surface) continue;
      const key = `${owner} ${surface.address}`;
      const { width, height } = surfaces.get(key) ?? surface;
      // The rest of one that is too large for a message.
      if (surface.adds)
        surfaces.get(key)?.volumes.push(...(surface.volumes ?? []));
      else surfaces.set(key, checked(surface));
      // One that `follows` its size with the camera does so only while the user
      // is where the Shell has framed it.
      if (
        surface.follows &&
        surface.address === focused?.address &&
        (surface.width !== width || surface.height !== height)
      )
        await refit(surface.address);
    }
    if (owner !== stand) return;
    stages.drew(result ?? {});
    const { act, more } = result ?? {};
    if (act) stages.act(act.stage, act);
    if (more) await draw(stand, "app.refresh", {});
  }
  async function toStage(name) {
    const { areas } = await snapshot();
    const area = areas.find((a) => a.address === stages.floorOf(name));
    return area && fly(area);
  }
  const snapshot = () => host.call(manager, "screen.snapshot");
  // An assistant can bring something into view, but never against the user's
  // own hand on the camera.
  async function show({ element, done, fail }) {
    try {
      if (performance.now() - moved < 1500)
        throw Error("The user is moving the view. Ask before trying again.");
      const { area, target, card } = view.locate(element);
      // A card is part of the Shell, so it never leaves the screen.
      if (card) return done();
      if (!area) throw Error("That element is no longer on screen");
      focused = target ? undefined : { address: area.address };
      const [, , , yaw, pitch, height] = scene.view;
      await host.call(
        manager,
        "screen.view",
        target
          ? {
              address: area.address,
              pose: [
                ...target.at,
                yaw,
                Math.min(pitch, 60),
                Math.max(
                  4,
                  Math.min(height, Math.max(9, 5 * Math.max(...target.size))),
                ),
              ],
            }
          : jump(area),
      );
      done();
    } catch (error) {
      fail(error);
    }
  }
  // Only a hand on the controls shows that somebody is there to see a result.
  const present = new Set(
    "point press navigate view scroll input key type select reposition"
      .split(" ")
      .map((name) => `screen.${name}`),
  );
  return async function screen(name, payload) {
    let result;
    try {
      result = await run(name, payload);
    } catch (error) {
      // Before the first picture there is nothing to go on with. Later the step
      // is lost, unless the World or the Shell do not answer either.
      if (!scene) throw error;
      console.warn(`${name}: ${undone}`, error);
      report(shell.address, undone);
      result = await decorate(await snapshot());
    }
    if (present.has(name)) {
      const current = currentAgent();
      if (current) agents.look(current);
    }
    return result;
  };
  async function run(name, payload) {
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
        await ask(
          owner,
          "app.hover",
          owner === target?.application ? hover : {},
        );
      }
      if (previous || target) await decorate(await snapshot());
      const { label, x, y } = payload;
      if (!label || scene.overlay.modal || scene.overlay.menu) return scene;
      const overlay = { ...scene.overlay, parts: [...scene.overlay.parts] };
      const letters = { size: 14 };
      const text = cut(label, letters, viewport.width - 32);
      const w = widthOf(text, letters) + 20;
      const left = Math.max(6, Math.min(viewport.width - w - 6, x - 12));
      const top = y < 50 ? y + 22 : y - 43;
      const group = `tip:${text}`;
      overlay.parts.push(
        {
          group,
          from: { y, h: 0 },
          x: left,
          y: top,
          w,
          h: 30,
          color: palette.page,
          layer: 100,
          finish: "tip",
        },
        {
          group,
          x: left + 10,
          y: top + 7,
          label: text,
          ...letters,
          color: palette.text,
          layer: 101,
        },
      );
      overlay.hint = { text, left, top };
      return { ...scene, overlay };
    }
    if (name === "screen.touch") {
      // The pointer moved from one application's window to another's, or away.
      const target = scene.controls.find(
        (c) =>
          c.application &&
          c.address === payload.address &&
          c.action === payload.action,
      )?.application;
      const last = touching;
      touching = target;
      for (const owner of new Set([last, target]))
        if (drawing(owner).some(([, surface]) => surface.touch))
          await host
            .call(owner, "app.touch", owner === target ? payload : {})
            // It may just have closed, and this is only for show.
            .catch(() => {});
      return {};
    }
    if (name === "screen.hand") {
      const { address } = payload;
      await host.call(manager, name, host.entries.has(address) ? payload : {});
      return {};
    }
    if (name === "screen.called") {
      const { stage } = payload;
      const address = stage && stages.floorOf(stage);
      // What has no floor of its own stands on the assistant.
      senses.called(address ? undefined : stage);
      await host.call(manager, name, address ? { address, id: stage } : {});
      return {};
    }
    if (name === "screen.draft") {
      stages.draft(payload);
      return {};
    }
    if (name === "screen.point") {
      view.point(payload);
      return {};
    }
    if (name === "screen.snapshot") {
      const reveal = view.takeReveal();
      if (reveal) await show(reveal);
      // The message that asks something also changes the agent's own window,
      // which takes far longer to draw. Show the question first and let the
      // applications follow in the next picture.
      const ahead = stages.takeAsked() && (dirty.size > 0 || stages.busy);
      if (ahead) stages.repaint();
      else void placeStages();
      const batch = ahead ? [] : [...dirty];
      if (!ahead) dirty.clear();
      for (const [owner, id] of batch) {
        const entry = host.entries.get(owner);
        if (entry?.actor.id !== id) continue;
        if (entry.rendering) {
          const record = host.core({ op: "description", address: owner });
          if (record.description.messages["app.layout"]) await layout(owner);
        } else if (drawing(owner).length) {
          const { active } = shell.snapshot();
          await ask(
            entry.actor,
            "app.refresh",
            { active: surfaces.has(`${owner} ${active}`) },
            undrawn,
          );
        }
      }
    }
    if (name === "screen.reposition") {
      const { address, x, z, held, at } = payload;
      const target = scene.controls.find(
        (c) => c.area && c.address === address,
      );
      if (
        target &&
        (!held || (!shell.snapshot().dialog && !scene.overlay.menu)) &&
        host.entries.get(address)?.ownerId
      ) {
        try {
          const moved = await host.call(address, name, {
            x,
            z,
            held,
            ...(held && { at }),
          });
          if (moved.x !== target.area.x || moved.z !== target.area.z)
            focused = undefined;
          if (!held) stages.moved(address, moved);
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
      if (target?.stage) stages.scroll(payload);
      else if (target && !shell.snapshot().dialog) {
        await shell.activate(target.address);
        await ask(target.application, "app.scroll", payload);
      }
      return decorate(await snapshot());
    }
    if (name === "screen.select") {
      // Like a drag of a scrollbar, a late one of a window that is gone is
      // harmless.
      const { address, id, ...at } = payload;
      const target = scene.controls.find(
        (c) => c.select?.id === id && c.address === address,
      );
      let result;
      if (target && !shell.snapshot().dialog) {
        if (at.phase === "down") shell.dismissMenu();
        await shell.activate(target.address);
        const about = { instance: address, id, ...at };
        result = await ask(target.application, "app.select", about);
      }
      const next = await decorate(await snapshot());
      if (result?.typing) next.overlay.refocus = "typing";
      return next;
    }
    if (name === "screen.type") {
      const owner = host.entries.get(payload.instance)?.state.owner;
      let copied;
      const written = payload.events.some((e) => e.kind !== "focus");
      // What cannot reach the server would look as if it had been written.
      if (rests({ owner }) && written) {
        report(owner, "Not written, no connection");
        return decorate(await snapshot());
      }
      await contain(owner, undone, async () => {
        const response = await shell.type(payload);
        copied = response?.result?.copy;
        if (response) await applyAction(response.owner, response.result);
      });
      const next = await decorate(await snapshot());
      return typeof copied === "string" ? { ...next, copied } : next;
    }
    if (name === "screen.input" && payload.stage) {
      stages.draft({ ...payload, element: payload.key, value: payload.text });
      stages.next(payload);
      return decorate(await snapshot());
    }
    if (name === "screen.input" || name === "screen.key") {
      let submitted = false,
        typing = false;
      const { active } = shell.snapshot();
      const owner = host.entries.get(payload.instance ?? active)?.state.owner;
      const { editor } = scene.controls.find((c) => c.editor) ?? {};
      // What was written stays in the line. Looking for something that is here
      // needs no server.
      if (rests({ owner }) && editor?.mode !== "search") {
        if (name === "screen.input") report(owner, "Not sent, no connection");
        return { ...(await decorate(await snapshot())), submitted };
      }
      await contain(owner, undone, async () => {
        const response = await shell.input(payload, name === "screen.key");
        submitted = response?.result?.submitted === true;
        // The keyboard can go on to the text that the line has opened.
        typing = response?.result?.typing === "text";
        if (response) await applyAction(response.owner, response.result);
      });
      const next = await decorate(await snapshot());
      if (typing) next.overlay.refocus = "typing";
      return { ...next, submitted };
    }
    if (name === "world.info") return host.call(manager, name, payload);
    if (name === "screen.open") {
      return decorate((await openNext()) ?? (await snapshot()));
    }
    if (name === "screen.level") {
      senses.heard(payload);
      return {};
    }
    if (name === "screen.voice") {
      phase = payload.phase;
      await voice?.setPhase(phase);
      return decorate(await snapshot());
    }
    if (name === "screen.layout") {
      const first = !viewport;
      viewport = { ...payload, side: sideRoom(payload) };
      services.reducedMotion = viewport.reducedMotion;
      const { width, height, reducedMotion } = payload;
      if (first) shownLight = lightFor(payload);
      const saved = first && shell.session.saved;
      const { view: savedView, pose, ...restore } = saved || {};
      let next = await host.call(manager, name, {
        width,
        height,
        ...lightFor(payload),
        restore: saved ? restore : undefined,
        reducedMotion,
      });
      if (first) {
        waiting = startup(saved, payload.launch);
        if (pose || savedView === "plan") {
          lastView = { view: savedView, pose };
          if (!waiting.length) waiting = [async () => {}];
        }
        if (waiting.length && !reducedMotion) {
          // The first one loads while the loading mark is still on screen.
          const loading = waiting[0]();
          loading.catch(() => {});
          waiting[0] = () => loading;
        } else {
          // Without the flight of the mark there is nothing to wait for.
          do next = (await openNext()) ?? (await snapshot());
          while (waiting.length);
        }
      } else {
        const owners = [...surfaces.keys()].map((key) => key.split(" ")[0]);
        // This one also has the Stages that could not be drawn before.
        if (host.entries.has(stand)) owners.push(stand);
        for (const address of new Set(owners)) await layout(address);
        const area = next.areas.find((a) => a.address === focused?.address);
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
      // Nothing gets a floor before what belongs to the start has its turn.
      while (waiting.length) await openNext();
      await toggle(payload.group);
      focused = undefined;
      return decorate(await snapshot());
    }
    if (name === "screen.effects") shownLight = lightFor(payload);
    if (name === "screen.act") {
      const next = await shellAction(payload.action);
      return decorate(next ?? (await snapshot()));
    }
    if (name === "screen.press" || name === "screen.dismiss") {
      if (name === "screen.dismiss") view.clear();
      // A background notice may change the overlay while a card or tray
      // press is queued. Re-pick its exact instance and action below. What a
      // list or the input line offers can move meanwhile, so it is found by
      // what it does. A dialog is only answered as it was shown.
      const named = payload.hit?.owner && !shell.snapshot().dialog;
      if (
        !named &&
        (!payload.hit || payload.hit.owner) &&
        !shell.current(payload.revision ?? scene.overlay.revision)
      )
        return decorate(await snapshot());
      const target =
        name === "screen.dismiss"
          ? scene.controls.findLast(
              (c) => c.anchor === "dialog" && c.action === "dismiss",
            )
          : named
            ? scene.controls.find(
                (c) =>
                  c.overlay &&
                  !c.tray &&
                  !c.stage &&
                  c.owner === payload.hit.owner &&
                  c.action === payload.hit.action,
              )
            : pickControl(scene.controls, payload.x, payload.y);
      if (named && !target) return decorate(await snapshot());
      if (
        payload.hit &&
        !payload.hit.owner &&
        (shell.snapshot().dialog ||
          target?.action !== payload.hit.action ||
          (payload.hit.tray
            ? target?.tray !== payload.hit.tray
            : payload.hit.stage
              ? target?.stage !== payload.hit.stage ||
                target.version !== payload.hit.version
              : target?.overlay || target?.address !== payload.hit.address))
      )
        return decorate(await snapshot());
      if (target?.stage) {
        const { seen = target.seen } = payload.hit ?? {};
        const there = stages.press({ ...target, seen });
        const next = there && (await toStage(there));
        return decorate(next || (await snapshot()));
      }
      if (stages.editing) {
        stages.stopEditing();
        if (target?.action === "compose") {
          const next = await decorate(await snapshot());
          next.overlay.refocus = true;
          return next;
        }
      }
      if (target?.overlay) {
        if (target.owner === shell.address) {
          const next = await shellAction(target.action);
          return decorate(next ?? (await snapshot()));
        }
        const result = await contain(target.owner, undone, async () => {
          const result = await shell.dispatch(target);
          await applyAction(target.owner, result);
          return result;
        });
        const next = await decorate(await snapshot());
        if (result?.typing)
          next.overlay.refocus = result.typing === "text" ? "typing" : true;
        return next;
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
        const result = await ask(target.application, "app.press", {
          instance: target.address,
          action: target.action,
          seen: payload.hit?.seen,
        });
        const next = await decorate(await snapshot());
        // The input line, or a text that the application draws itself.
        if (result?.typing)
          next.overlay.refocus = result.typing === "text" ? "typing" : true;
        return next;
      }
      return decorate(await snapshot());
    }
    if (name === "screen.navigate" || name === "screen.view")
      moved = performance.now();
    if (name === "screen.view" && payload.address) {
      const area = scene.areas.find((a) => a.address === payload.address);
      focused = area ? { address: area.address } : undefined;
      payload = jump(area);
    } else if (name === "screen.navigate" || name === "screen.view")
      focused = undefined;
    return decorate(await host.call(manager, name, payload));
  }
}
