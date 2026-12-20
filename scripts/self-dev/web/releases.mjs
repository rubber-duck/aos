import { accessPanel } from "/permissions.mjs";
import { call } from "/bridge.mjs";
import { button, byId, confirmAction, message, node, toast } from "/view.mjs";

const short = (id) => id?.slice(0, 10) || "";
const phases = {
  idle: "Idle",
  starting: "Starting",
  building: "Building",
  ready: "Ready",
  failed: "Failed",
};

function dataList(values) {
  const parts = [];
  for (const [key, value] of Object.entries(values)) {
    const label = key.replace(/([a-z])([A-Z])/g, "$1 $2");
    const text = Array.isArray(value)
      ? value.join(", ")
      : typeof value === "object" && value
        ? JSON.stringify(value, null, 2)
        : String(value ?? "");
    parts.push(node("dt", label), node("dd", text || "—"));
  }
  return parts;
}

function saved(release, state, run) {
  const entry = node("div", "", "release");
  const { id, created, revisions, pin } = release;
  const heading = node("div", "", "bar");
  const title = node("code", short(id));
  title.title = id;
  heading.append(title);
  if (id === state.active) heading.append(node("span", "Active", "active"));
  if (id === state.candidate && id !== state.active)
    heading.append(node("span", "Candidate", "candidate"));
  if (id === state.previous) heading.append(node("span", "Previous"));
  heading.append(node("time", new Date(created).toLocaleString()));
  const meta = node("details");
  meta.append(node("summary", "Build details"));
  const body = node("dl");
  body.append(
    ...dataList({
      release: id,
      "AOS revision": revisions?.aos,
      "IPP revision": revisions?.ipp,
      "IPP SDK": pin,
    }),
  );
  meta.append(body);
  const controls = node("div", "", "bar");
  const reproduce = button("Reproduce", () =>
    confirmAction(
      "Reproduce this release?",
      `Build again from the saved inputs and configuration of ${id}. The running preview will stay open.`,
      "Reproduce",
      () => run("reproduce", id),
    ),
  );
  reproduce.dataset.reproduce = id;
  controls.append(meta);
  if (state.access.build) controls.append(reproduce);
  if (id !== state.active && state.access.deploy.includes(id)) {
    const activate = button("Activate", () =>
      confirmAction(
        "Activate this release? · High risk",
        `Start ${id} with a new browser session and its matching IPP SDK. This runs code on the development machine and replaces the preview once startup succeeds.`,
        "Activate",
        () => run("activate", id),
      ),
    );
    activate.dataset.activate = id;
    activate.className = id === state.candidate ? "primary" : "accent";
    controls.append(activate);
  }
  entry.append(heading, controls);
  return entry;
}

export function releasePanel(open, dirty) {
  let state;
  let sending = false;
  const permissions = accessPanel();
  const activity = byId("activity");
  const history = byId("history");
  const log = byId("log");
  byId("health").onclick = open;
  byId("open-releases").onclick = open;
  byId("build").onclick = () => {
    if (dirty())
      confirmAction(
        "Build saved changes?",
        "Your draft is still open. Only applied changes will be included in this build.",
        "Build",
        () => run("build"),
      );
    else run("build");
  };
  byId("rollback").onclick = () =>
    confirmAction(
      "Roll back to the previous release?",
      `Start ${state.previous} with a new preview session. Existing external changes will remain.`,
      "Rollback",
      () => run("rollback"),
    );
  byId("restart").onclick = () =>
    confirmAction(
      "Restart the preview?",
      "The preview will reopen with the saved layout of built-in apps. Temporary app state will be lost.",
      "Restart",
      () => run("restart"),
    );
  byId("cancel").onclick = () => run("cancel");

  function controls() {
    const busy = ["building", "starting"].includes(state.phase);
    byId("build").disabled = !state.access.build || busy || sending;
    byId("restart").hidden = !state.access.recover;
    byId("rollback").hidden = !state.access.recover;
    byId("config-title").hidden = !state.access.manage;
    activity.hidden = !state.access.logs;
    byId("restart").disabled = busy || sending || !state.active;
    byId("rollback").disabled = busy || sending || !state.previous;
    byId("cancel").hidden = !busy || !state.access.cancel;
    byId("cancel").disabled = sending;
    byId("cancel").textContent =
      state.phase === "building" ? "Cancel build" : "Cancel";
    for (const entry of history.querySelectorAll("button"))
      entry.disabled = busy || sending;
    byId("progress").classList.toggle("running", busy);
  }

  async function run(op, id) {
    open();
    if (op === "build" || op === "reproduce") activity.open = true;
    sending = true;
    controls();
    try {
      // The subscription supplies the outcome. This only acknowledges dispatch.
      await call(op, id ? { id } : {});
    } catch (error) {
      toast(error.message);
    } finally {
      sending = false;
      controls();
    }
  }

  return (next) => {
    const prior = state;
    state = next;
    permissions(state);
    const {
      phase,
      step,
      candidate,
      active,
      running,
      previous,
      frame,
      pin,
      config,
      releases,
      error,
    } = state;
    document.body.dataset.phase = phase;
    byId("phase").textContent =
      phase === "failed" && running
        ? "Update failed"
        : phase === "ready" && !running
          ? "Built"
          : phases[phase];
    byId("current-id").textContent = short(running);
    byId("show-releases").classList.toggle(
      "pending",
      Boolean(candidate && candidate !== active),
    );
    byId("progress").textContent =
      step ||
      (!state.access.logs && phases[phase]) ||
      (active
        ? "Connecting to the active release…"
        : "Build AOS and IPP, then activate a release to start the preview.");
    byId("failure").hidden = !error;
    byId("failure").textContent = error || "";
    const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 20;
    log.textContent = state.log.join("\n") || "No build output yet.";
    if (follow) log.scrollTop = log.scrollHeight;
    byId("waiting").hidden = Boolean(state.preview);
    byId("preview-status").textContent =
      running && !state.preview
        ? "Preview access is restricted for this link."
        : phase === "failed"
          ? "Check Releases for details."
          : phase === "starting" || phase === "building"
            ? step
            : releases.length
              ? "Activate a release to start AOS."
              : "Build AOS and IPP, then activate a release to start the preview.";
    if (
      !prior ||
      active !== prior.active ||
      previous !== prior.previous ||
      candidate !== prior.candidate ||
      JSON.stringify(releases) !== JSON.stringify(prior.releases)
    ) {
      history.replaceChildren(
        ...releases.map((item) => saved(item, state, run)),
      );
      if (!releases.length) history.append(message("No saved releases yet."));
    }
    if (!prior || JSON.stringify(config) !== JSON.stringify(prior.config)) {
      byId("config").replaceChildren(...dataList(config));
    }
    if (
      !prior ||
      running !== prior.running ||
      pin !== prior.pin ||
      JSON.stringify(frame) !== JSON.stringify(prior.frame)
    ) {
      byId("runtime").replaceChildren(
        ...dataList(
          running
            ? {
                release: running,
                "IPP SDK": pin,
                "Verified frame": frame?.sequence,
                "Draw calls": frame?.drawCalls,
              }
            : { preview: "Not running" },
        ),
      );
    }
    controls();
  };
}
