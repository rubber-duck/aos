import { role } from "./areas.mjs";
import { checkedSide } from "./side-panel.mjs";

const anchors = new Set([
  "top-left",
  "top-center",
  "top-right",
  "bottom-left",
  "bottom-center",
  "bottom-right",
]);
function label(text) {
  if (typeof text !== "string" || !/^[ -~]{1,32}$/.test(text) || !text.trim())
    throw Error("Expected a short overlay label");
  return text;
}
function row(items) {
  if (!Array.isArray(items) || !items.length || items.length > 4)
    throw Error("Expected 1-4 overlay items");
  const result = items.map(({ text, action, tone = "normal" }) => {
    if (!["normal", "primary", "selected", "amber", "accent"].includes(tone))
      throw Error("Invalid overlay tone");
    if (
      action !== undefined &&
      (typeof action !== "string" ||
        !/^[a-z0-9._:-]{1,40}$/i.test(action) ||
        action === "dismiss")
    )
      throw Error("Invalid overlay action");
    return { text: label(text), action, tone };
  });
  if (result.reduce((n, item) => n + item.text.length, 0) > 36)
    throw Error("Overlay row too long");
  return result;
}

function token(value) {
  return typeof value === "string" && /^[a-z0-9._:-]{1,64}$/i.test(value);
}
/** The keys an application may use. The browser and the Shell have the rest. */
const appKeys = [
  "mod+b",
  "mod+k",
  "mod+.",
  "mod+enter",
  "arrowdown",
  "arrowup",
  "enter",
];
const trayIcons = new Set([
  "bell",
  "history",
  "write",
  "check",
  "refresh",
  "attach",
]);
/** Only the Shell's own actors can say that somebody listens or reads. */
const systemIcons = new Set(["mic", "muted", "eye"]);

function widget(owner, value, contextual = false) {
  const { anchor, items, progress, layout = "row", input } = value;
  if (layout === "side") {
    if (!contextual) throw Error("A side panel requires an active application");
    return checkedSide(owner, value);
  }
  if (layout === "input") {
    if (!contextual || anchor !== "bottom-center" || !input)
      throw Error("Input requires an active application slot");
    const {
      key,
      submit,
      placeholder,
      maxLength,
      mode = "done",
      disabled = false,
      attach = false,
      sensitive = false,
      initial,
      form = false,
      now,
      stop,
      typing,
    } = input;
    if (
      !token(key) ||
      !token(submit) ||
      typeof placeholder !== "string" ||
      !placeholder.trim() ||
      placeholder.length > 128 ||
      /\p{Cc}/u.test(placeholder) ||
      !Number.isInteger(maxLength) ||
      maxLength < 1 ||
      maxLength > 8192 ||
      !["send", "search", "done"].includes(mode) ||
      typeof disabled !== "boolean" ||
      typeof attach !== "boolean" ||
      typeof sensitive !== "boolean" ||
      typeof form !== "boolean" ||
      (initial !== undefined &&
        (typeof initial !== "string" || initial.length > maxLength)) ||
      (now !== undefined && !token(now)) ||
      (typing !== undefined &&
        !(token(typing?.id) && Number.isSafeInteger(typing.wanted ?? 0))) ||
      (stop !== undefined &&
        (!token(stop?.action) || typeof (stop.busy ?? false) !== "boolean"))
    )
      throw Error("Invalid input field");
    return {
      owner,
      anchor,
      layout,
      // Presses arrive through the items of a widget.
      items:
        stop && !stop.busy
          ? row([{ text: stop.label, action: stop.action }])
          : [],
      input: {
        key,
        submit,
        placeholder,
        maxLength,
        mode,
        disabled,
        attach,
        label: label(input.label),
        ...(sensitive && { sensitive }),
        ...(initial !== undefined && { initial }),
        ...(form && { form }),
        ...(now && { now }),
        ...(stop && { stop: { ...stop, label: label(stop.label) } }),
        ...(typing && {
          typing: {
            id: typing.id,
            label: label(typing.label),
            wanted: typing.wanted ?? 0,
          },
        }),
      },
    };
  }
  if (!anchors.has(anchor)) throw Error("Invalid overlay anchor");
  if (
    progress !== undefined &&
    !(Number.isFinite(progress) && progress >= 0 && progress <= 1)
  )
    throw Error("Invalid progress");
  const parts = row(items);
  if (layout === "tray") {
    const system = ["/apps/voice", "/apps/reading"].includes(owner.address);
    if (anchor !== "top-right") throw Error("Invalid tray contribution");
    for (const [i, { icon, badge, names, meters }] of items.entries()) {
      if (
        !parts[i].action ||
        !(trayIcons.has(icon) || (system && systemIcons.has(icon))) ||
        (names && !(system && names.every((n) => typeof n === "string"))) ||
        (meters && !system) ||
        (badge !== undefined &&
          badge !== "dot" &&
          !(Number.isSafeInteger(badge) && badge >= 0))
      )
        throw Error("Invalid tray icon or badge");
      Object.assign(parts[i], { icon, badge, names, meters });
    }
    return { anchor, items: parts, owner, layout };
  }
  if (
    layout !== "row" &&
    !(
      layout === "message" &&
      parts.length === 3 &&
      !parts[0].action &&
      !parts[1].action &&
      parts[2].action &&
      parts[2].text.length === 1
    )
  )
    throw Error("A message needs two labels and a short dismiss control");
  return { anchor, items: parts, progress, owner, layout };
}

function contribution(
  owner,
  allocation,
  { widgets = [], viewpoints = [], shortcuts = {}, agent },
) {
  if (
    !Array.isArray(widgets) ||
    widgets.length > anchors.size ||
    new Set(widgets.map((w) => w.anchor)).size !== widgets.length
  )
    throw Error("Expected one widget per anchor");
  if (
    !Array.isArray(viewpoints) ||
    viewpoints.length > 3 ||
    new Set(viewpoints.map((v) => v.id)).size !== viewpoints.length
  )
    throw Error("Expected up to three distinct viewpoints");
  const views = viewpoints.map(
    ({ id, label: name, target, yaw, pitch, width, height }) => {
      if (
        typeof id !== "string" ||
        !/^[a-z0-9-]{1,20}$/.test(id) ||
        label(name).length > 12 ||
        !Array.isArray(target) ||
        target.length !== 3 ||
        ![...target, yaw, pitch, width, height].every(Number.isFinite) ||
        target[0] < 0 ||
        target[0] > allocation.width ||
        target[2] < 0 ||
        target[2] > allocation.depth ||
        target[1] < 0 ||
        target[1] > 20 ||
        Math.abs(yaw) > 72 ||
        pitch < 3 ||
        pitch > 89 ||
        width < 3 ||
        width > 45 ||
        height < 3 ||
        height > 55
      )
        throw Error("Invalid Area viewpoint");
      return { id, label: name, target, yaw, pitch, width, height };
    },
  );
  if (
    !shortcuts ||
    Array.isArray(shortcuts) ||
    typeof shortcuts !== "object" ||
    Object.entries(shortcuts).some(
      ([key, value]) => !appKeys.includes(key) || !token(value),
    )
  )
    throw Error("Unsupported application shortcut");
  if (
    agent !== undefined &&
    (typeof agent !== "string" ||
      !/^[a-z0-9_-]{1,48}\/[0-9a-f]{16}$/i.test(agent))
  )
    throw Error("Expected the path of an agent");
  return {
    owner,
    agent,
    widgets: widgets.map((w) => widget(owner, w, true)),
    views,
    shortcuts,
  };
}

export const incoming = (description) => ({
  directions: ["incoming"],
  description,
  schema: { type: "object" },
});

// Only the host input controller can activate an instance or follow a hint.
// The shell keeps registrations for inactive applications so switching never
// requires calling back into a worker from inside the Shell's own mailbox.
export async function startShell(host, manager, changed) {
  const address = manager + "/shell";
  const signals = new Map();
  const applications = new Map(),
    persistent = new Map();
  let active = null,
    menu = null,
    dialog,
    catalog = [],
    page = 0,
    controlsRevision = 0,
    revision = 0;
  function authorized(owner, action) {
    const entry = host.entries.get(owner.address);
    // Nobody hears what is pressed for one that has crashed.
    if (entry?.actor.id !== owner.id || entry.failure) return false;
    try {
      host.core({
        op: "check",
        subject: owner.id,
        action,
        target: service.actor.id,
      });
      return true;
    } catch {
      return false;
    }
  }
  function owns(owner, instance) {
    const entry = host.entries.get(instance);
    return entry?.ownerId === owner.id && entry.state.owner === owner.address;
  }
  // Equal-width label changes (e.g. a clock tick) leave all fixed-width
  // hit targets intact. Never let a sender opt out of stale input checks.
  function sameControls(previous, next) {
    return (
      previous?.length === next.length &&
      next.every(({ anchor, layout, items }, index) => {
        const old = previous[index];
        return (
          old.anchor === anchor &&
          old.layout === layout &&
          old.items.length === items.length &&
          items.every(
            ({ text, action, icon }, i) =>
              old.items[i].action === action &&
              old.items[i].icon === icon &&
              old.items[i].text.length === text.length,
          )
        );
      })
    );
  }
  function backgroundRows() {
    // Keep passive message stacks below ordinary rows, including when a
    // contributor has been disabled and comes back later.
    return [...persistent.values()]
      .flatMap((group) => group.widgets)
      .sort(
        (a, b) =>
          Number(a.layout === "message") - Number(b.layout === "message"),
      );
  }
  function publish(controlsChanged = true) {
    service.state = {
      active,
      menu,
      instances: catalog,
      attention: [...signals.keys()],
      contributors: [...applications.keys()],
      persistent: [...new Set(backgroundRows().map((w) => w.owner.address))],
      dialog: dialog?.instance ?? null,
      viewpoints: applications.get(active)?.views ?? [],
    };
    service.revision = ++revision;
    if (controlsChanged) controlsRevision = revision;
  }
  function prune() {
    let dirty = false;
    const live = [];
    for (const { ownerId, state } of host.entries.values()) {
      if (ownerId && host.entries.get(state.owner)?.actor.id === ownerId)
        live.push({ address: state.address, title: state.title });
    }
    if (
      live.length !== catalog.length ||
      live.some(
        (e, i) =>
          e.address !== catalog[i].address || e.title !== catalog[i].title,
      )
    ) {
      catalog = live;
      if (!catalog.some((e) => e.address === active)) active = null;
      dirty = true;
    }
    for (const [instance, app] of applications) {
      if (
        !owns(app.owner, instance) ||
        !authorized(app.owner, "shell.contribute")
      ) {
        applications.delete(instance);
        dirty = true;
      }
    }
    for (const [instance, owner] of signals) {
      if (!owns(owner, instance) || !authorized(owner, "shell.attention")) {
        signals.delete(instance);
        dirty = true;
      }
    }
    for (const [id, value] of persistent) {
      if (!authorized(value.owner, "shell.persist")) {
        persistent.delete(id);
        dirty = true;
      }
    }
    if (
      dialog &&
      (dialog.instance !== active ||
        !applications.has(active) ||
        !authorized(dialog.owner, "dialog.set"))
    ) {
      dialog = undefined;
      dirty = true;
    }
    if (dirty) publish();
    return dirty;
  }
  function current(rendered) {
    prune();
    return rendered >= controlsRevision && rendered <= revision;
  }
  function known(rendered) {
    prune();
    return rendered <= revision;
  }
  function select(instance) {
    if (dialog || instance === active) return;
    if (instance !== null && !catalog.some((a) => a.address === instance))
      throw Error("Unknown application");
    menu = null;
    active = instance;
    publish();
  }
  const service = host.register(
    address,
    {
      actorType: "shell",
      description: "Activation, camera hints and screen-space contributions",
      messages: {
        "shell.activate": incoming("Select a live instance from user input"),
        "shell.attention": incoming(
          "Set or clear an indication on an owned instance",
        ),
        "shell.contribute": incoming(
          "Replace an owned instance's widgets and camera hints",
        ),
        "shell.persist": incoming(
          "Replace background widgets independently of activation",
        ),
        "dialog.set": incoming(
          "Open, update or close the active application's dialog",
        ),
      },
    },
    async (request) => {
      const { type, payload } = request.message;
      const owner = request.from;
      const { instance, widgets } = payload;
      prune();
      if (type === "shell.activate") {
        if (owner.id !== host.driver.actor.id)
          throw Error("Only user input can activate an application");
        select(instance);
      } else {
        if (!authorized(owner, type)) throw Error("Shell permission denied");
        let controlsChanged = true;
        if (type === "shell.persist") {
          if (!Array.isArray(widgets) || widgets.length > 3)
            throw Error("Expected up to three persistent widgets");
          const next = widgets.map((w) => widget(owner, w));
          controlsChanged = !sameControls(
            persistent.get(owner.id)?.widgets,
            next,
          );
          if (next.length) persistent.set(owner.id, { owner, widgets: next });
          else persistent.delete(owner.id);
        } else {
          if (!owns(owner, instance))
            throw Error("This actor does not own that application");
          if (type === "shell.attention") {
            if (typeof payload.active !== "boolean")
              throw Error("Expected an attention flag");
            if (payload.active) signals.set(instance, owner);
            else signals.delete(instance);
            controlsChanged = false;
          } else if (type === "shell.contribute") {
            const next = contribution(
              owner,
              host.entries.get(instance).state,
              payload,
            );
            // An application says the same again for each new picture. That
            // must not refuse a key that is pressed meanwhile. Neither must the
            // panel at the side, where a press names its action.
            const meant = (app) =>
              JSON.stringify({
                ...app,
                widgets: app?.widgets.filter((w) => w.layout !== "side"),
              });
            controlsChanged = meant(applications.get(instance)) !== meant(next);
            applications.set(instance, next);
          } else if (type === "dialog.set") {
            if (instance !== active || !applications.has(instance))
              throw Error("Dialog requires the active application");
            const value = payload.dialog;
            if (value === null) dialog = undefined;
            else {
              if (
                !Array.isArray(value?.rows) ||
                !value.rows.length ||
                value.rows.length > 6
              )
                throw Error("Expected 1-6 dialog rows");
              dialog = {
                instance,
                owner,
                title: label(value.title),
                rows: value.rows.map(row),
              };
              menu = null;
            }
          } else throw Error("Unsupported Shell action");
        }
        publish(controlsChanged);
      }
      await host.reply(service, request, "shell.applied", { revision });
      changed();
    },
    false,
  );
  publish();
  const record = await host.call(
    host.namespace + "/_registry",
    "registry.describe",
    { address },
  );
  const edges = await role(host, "shell-application", record, [
    "shell.contribute",
  ]);
  // For an agent to ask for. No application has it from the start.
  await role(host, "shell-attention", record, ["shell.attention"]);
  const dialogs = await role(host, "shell-dialog", record, ["dialog.set"]);
  const background = await role(host, "shell-background", record, [
    "shell.persist",
  ]);
  function snapshot() {
    prune();
    const app = applications.get(active);
    const widgets = [];
    widgets.push(...backgroundRows());
    if (app) widgets.push(...app.widgets);
    return {
      revision,
      active,
      widgets,
      dialog,
      menu,
      page,
      owner: service.actor,
      windows: catalog.map((w) => ({
        ...w,
        active: w.address === active,
        attention: signals.has(w.address),
      })),
      views: app?.views ?? [],
      // The conversation an application says it shows, and which one says so.
      about: app?.agent && { agent: app.agent, by: app.owner.address },
      shortcuts: { ...app?.shortcuts },
    };
  }
  function dismissMenu() {
    if (!menu) return false;
    menu = null;
    publish();
    return true;
  }
  return {
    address,
    edges,
    /** The conversation that an application says it shows on this Area. */
    agentOn: (instance) => applications.get(instance)?.agent,
    /** Whose window says that it shows this conversation, in front or not. */
    showing(agent) {
      prune();
      const all = [...applications.values()];
      return all.find((app) => app.agent === agent)?.owner.address;
    },
    resource: record.authorization.resource,
    async input(payload, shortcut) {
      // Text names the field that it was written for, and a command names its
      // action. So both stay valid while the controls around them change. Enter
      // and the arrows mean what is shown, so they need the newest picture.
      const named = !shortcut || payload.key?.startsWith("mod+");
      if (
        !(named ? known : current)(payload.revision) ||
        payload.instance !== active ||
        dialog ||
        menu
      )
        return;
      const app = applications.get(active);
      if (!app || !owns(app.owner, active)) return;
      const owner = app.owner.address;
      if (shortcut) {
        const action = Object.hasOwn(app.shortcuts, payload.key)
          ? app.shortcuts[payload.key]
          : undefined;
        if (!action || (named && action !== payload.action)) return;
        return {
          owner,
          result: await host.call(app.owner, "app.press", {
            instance: active,
            action,
          }),
        };
      }
      const input = app.widgets.find((w) => w.layout === "input")?.input;
      const { key, action, text } = payload;
      if (
        !input ||
        input.disabled ||
        key !== input.key ||
        (action !== input.submit && action !== input.now) ||
        typeof text !== "string" ||
        !(text.trim() || input.form) ||
        text.length > input.maxLength
      )
        return;
      return {
        owner,
        result: await host.call(app.owner, "app.input", {
          instance: active,
          key,
          action,
          text,
        }),
      };
    },
    /**
     * Keys for the text that the active application draws itself. They name it,
     * so they never land in another one that came in front meanwhile.
     */
    async type({ instance, id, events }) {
      if (instance !== active || dialog) return;
      const app = applications.get(active);
      if (!app || !owns(app.owner, active)) return;
      const { input } = app.widgets.find((w) => w.layout === "input") ?? {};
      if (input?.typing?.id !== id) return;
      const payload = { instance: active, id, events };
      return {
        owner: app.owner.address,
        result: await host.call(app.owner, "app.type", payload),
      };
    },
    dialogs,
    background,
    prune,
    current,
    snapshot,
    viewpoint: (instance, id) =>
      instance === active
        ? applications.get(instance)?.views.find((view) => view.id === id)
        : undefined,
    dismissMenu,
    /** Open one of the Shell's own lists, or close it. */
    toggleMenu(name) {
      if (dialog) return;
      menu = menu === name ? null : name;
      page = 0;
      publish();
    },
    nextPage() {
      page++;
      publish();
    },
    activate: (instance) => host.call(address, "shell.activate", { instance }),
    async dispatch(target) {
      // The control is found again by its action, so it may have moved. In a
      // dialog it has to be the one that was shown.
      if (!target.action || !(dialog ? current : known)(target.revision))
        return;
      const state = snapshot();
      const { anchor, owner, action } = target;
      const entry =
        dialog ??
        state.widgets.find(
          (w) =>
            w.anchor === anchor &&
            w.owner.address === owner &&
            w.items.some((i) => i.action === action),
        );
      if (!entry || entry.owner.address !== owner) return;
      dismissMenu();
      if (dialog && action === "dismiss") {
        dialog = undefined;
        publish();
      }
      const app = host.core({ op: "description", address: owner });
      if (!app?.description.messages["app.overlay"]) return;
      return host.call(app.actor, "app.overlay", {
        action,
        anchor,
        instance: active,
      });
    },
  };
}
