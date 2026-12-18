import { incoming } from "./shell.mjs";

const defaults = { visible: true, connection: true, clock: "24h" };
const formats = ["24h", "12h", "off"];

function configure(current, patch) {
  if (
    !patch ||
    typeof patch !== "object" ||
    Array.isArray(patch) ||
    Object.keys(patch).some((k) => !Object.hasOwn(defaults, k))
  )
    throw Error("Unknown status setting");
  const next = { ...current, ...patch };
  if (
    typeof next.visible !== "boolean" ||
    typeof next.connection !== "boolean" ||
    !formats.includes(next.clock)
  )
    throw Error("Invalid status setting");
  return next;
}

function localTime(now, format) {
  if (format === "off") return null;
  const h = now.getHours();
  const hours = format === "12h" ? h % 12 || 12 : h;
  const suffix = format === "12h" ? (h < 12 ? " AM" : " PM") : "";
  return (
    [hours, now.getMinutes()].map((n) => String(n).padStart(2, "0")).join(":") +
    suffix
  );
}

function widgets({ settings, expanded, time, connected, pending }) {
  const access = {
    icon: "shield",
    text: "Access control",
    action: "status:access",
    badge: pending,
  };
  if (!settings.visible)
    return pending
      ? [{ anchor: "top-right", layout: "tray", items: [access] }]
      : [];
  const row = (items) => ({ anchor: "top-right", items });
  const toggle = (text, tone = "normal") => ({
    text,
    action: "status:settings",
    tone,
  });
  const items = [access];
  if (settings.connection) items.push(toggle(connected ? "Online" : "Offline"));
  if (time) items.push(toggle(time, "accent"));
  items.push(toggle(expanded ? "x" : "..."));
  const rows = [{ ...row(items), layout: "status" }];
  if (expanded) {
    const option = (text, action, selected) => ({
      text,
      action,
      tone: selected ? "selected" : "normal",
    });
    rows.push(
      row([
        { text: "Clock" },
        ...formats.map((format) =>
          option(
            format === "off" ? "Off" : format,
            `clock:${format}`,
            settings.clock === format,
          ),
        ),
      ]),
      row([
        { text: "Connection" },
        option("On", "connection:on", settings.connection),
        option("Off", "connection:off", !settings.connection),
      ]),
    );
  }
  return rows;
}

// The actor owns the timer and sends updates through its own AOS mailbox.
// Serializing ticks and edits prevents a late tick from undoing a preference.
export async function startStatus(host, shell, link, saved, save, openAccess) {
  const address = "/apps/status";
  let timer,
    pending = 0;
  let settings = defaults;
  try {
    settings = configure(defaults, saved ?? {});
  } catch {
    // An obsolete or damaged browser preference must not block login.
  }
  const entry = host.register(
    address,
    {
      actorType: "status",
      description: "Browser-local clock and AOS connection status",
      messages: {
        "status.configure": incoming(
          "Change bar visibility, clock format or connection indicator",
        ),
        "status.refresh": incoming("Update local time and connection state"),
        "status.toggle": incoming("Show or hide the status bar"),
        "app.overlay": incoming(
          "Handle a status preference selected by the user",
        ),
      },
    },
    async (request) => {
      if (request.from.id !== host.driver.actor.id)
        throw Error("Only the user can change status settings");
      const { type, payload } = request.message;
      let { expanded, settings } = entry.state;
      const before = settings;
      if (type === "status.configure") settings = configure(settings, payload);
      else if (type === "status.toggle")
        settings = { ...settings, visible: !settings.visible };
      else if (type === "app.overlay") {
        const action = payload.action;
        if (action === "status:settings") expanded = !expanded;
        else if (action === "status:access") {
          expanded = false;
          openAccess();
        } else if (expanded && action.startsWith("clock:"))
          settings = configure(settings, { clock: action.slice(6) });
        else if (
          expanded &&
          (action === "connection:on" || action === "connection:off")
        )
          settings = { ...settings, connection: action === "connection:on" };
        else throw Error("Invalid status action");
      } else if (type !== "status.refresh")
        throw Error("Unsupported status action");
      const now = new Date();
      const next = {
        pending,
        expanded: settings.visible && expanded,
        settings,
        time: settings.visible ? localTime(now, settings.clock) : null,
        connected: link.readyState === WebSocket.OPEN,
      };
      await host.rpc(
        entry,
        shell.address,
        "shell.persist",
        { widgets: widgets(next) },
        request,
      );
      entry.state = next;
      entry.revision++;
      if (settings !== before) save(settings);
      clearTimeout(timer);
      if (next.time && host.entries.get(address) === entry) {
        const boundary = now.getTime() + 60000 - (now.getTime() % 60000);
        timer = setTimeout(
          () =>
            refresh().catch((error) =>
              console.warn("Status update stopped", error),
            ),
          Math.max(0, boundary - Date.now()),
        );
      }
      await host.reply(entry, request, "status.applied", next);
    },
    false,
  );
  entry.state = { settings, expanded: false };
  entry.closeService = () => clearTimeout(timer);
  await host.call(`${host.namespace}/_auth`, "auth.roles.assign", {
    ...shell.background,
    subject: entry.actor.id,
  });
  const refresh = () => host.call(address, "status.refresh");
  await refresh();
  async function update(type) {
    if (host.entries.get(address) !== entry) return;
    try {
      await host.call(address, type);
    } catch (error) {
      // A revoked optional contribution must not tear down the room.
      if (!String(error).includes("PermissionDenied")) throw error;
    }
  }
  return {
    toggleStatus: () => update("status.toggle"),
    setPending(count) {
      pending = count;
      update("status.refresh").catch((error) =>
        console.warn("Access indicator update failed", error),
      );
    },
  };
}
