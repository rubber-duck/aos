import { AccessDenied } from "./authority.mjs";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync, renameSync } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { discover, readOptional } from "./config.mjs";
import { build, configuration, reproduce, verify } from "./release.mjs";

const secret = () => randomBytes(32).toString("hex");
const releaseID = /^[a-f0-9]{64}$/;

async function describeRelease(home, id) {
  const dir = join(home, "releases", id);
  const file = join(dir, "build.json");
  const { config, revisions } = await readOptional(file);
  if (!config.browser) throw Error("Missing browser build profile");
  const world = await readOptional(join(dir, "browser/world.json"));
  const pin = world.graph[`${world.package}@${world.version}`]["@ipp/sdk"];
  return {
    id,
    revisions,
    pin,
    created: (await stat(file)).mtime.toISOString(),
  };
}

// The backend receives its own temporary state, login and fixed preview origin.
// The operator credential never enters the child environment or iframe.
async function launch(home, dir, port, slot, browser, id, signal) {
  const state = await mkdtemp(join(home, "session-"));
  if (signal.aborted) {
    await rm(state, { recursive: true, force: true });
    signal.throwIfAborted();
  }
  const code = secret();
  const origin = "http://127.0.0.1:" + slot;
  const child = spawn(
    join(dir, "aos-native"),
    [
      "app-serve",
      "--bundle",
      join(dir, "browser"),
      "--port",
      String(slot),
      "--state",
      state,
    ],
    {
      cwd: state,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: "/usr/bin:/bin",
        HOME: state,
        AOS_STUDIO_PORT: String(port),
        AOS_APP_CODE: code,
      },
    },
  );
  const ready = Promise.withResolvers();
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    errors = (errors + chunk).slice(-2000);
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (line === origin + "/") ready.resolve();
  });
  child.once("error", (e) => ready.reject(e));
  const done = new Promise((resolve) =>
    child.once("close", (status, signal) => {
      const error = Error(
        `Preview process stopped (${signal ?? status}). ${errors}`,
      );
      ready.reject(error);
      resolve(error);
    }),
  );
  return {
    id,
    slot,
    done,
    ready: ready.promise,
    pid: child.pid,
    view: { origin, code, ticket: secret(), ...browser },
    async stop() {
      child.kill();
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
      await done;
      clearTimeout(timer);
      await rm(state, { recursive: true, force: true });
    },
  };
}

export async function controller(home, port, operator, options = {}) {
  const file = join(home, "active.json");
  const saved = (await readOptional(file)) ?? { active: null, previous: null };
  const releases = [];
  for (const id of await readdir(join(home, "releases"))) {
    if (!releaseID.test(id)) continue;
    try {
      releases.push(await describeRelease(home, id));
    } catch (error) {
      console.warn("Unreadable release", id, error.message);
    }
  }
  releases.sort((a, b) => b.created.localeCompare(a.created));
  const profile = async (id) => {
    if (!releaseID.test(id)) throw Error("Invalid release");
    return (await readOptional(join(home, "releases", id, "build.json")))
      ?.config;
  };
  const config =
    (saved.active &&
      (await configuration(home, saved.active).catch(() => null))?.config) ??
    (await readOptional(join(home, "config.json"))) ??
    (await discover({ ...options, browser: true }));
  if (!config.browser) throw Error("Expected a browser installation");
  const state = {
    ...saved,
    releases,
    config,
    phase: "idle",
    step: "",
    candidate: null,
    error: null,
    log: [],
  };
  const observers = new Set();
  let sdk,
    live,
    retired,
    pending,
    job,
    closed = false,
    recovering = false;
  function status() {
    return {
      ...state,
      running: live?.id ?? null,
      pin: live?.view.pin ?? null,
      frame: live?.frame ?? null,
      live: live?.view,
      pending: pending?.view,
    };
  }
  // Only a release controller can see its preview login and frame ticket.
  // Never send raw build output, local paths or other subjects to observers.
  function view(actor, snapshot, links) {
    const can = actor.can;
    const manage = can("manage");
    const build = can("build");
    const recover = can("recover");
    const read = ["aos", "ipp"].filter((project) => can("read", project));
    const edit = read.filter((project) => can("edit", project));
    const deploy = snapshot.releases
      .filter((r) => can("deploy", r.id))
      .map((r) => r.id);
    const controlsJob = manage || actor === job?.actor;
    const controlsLive = manage || recover || deploy.includes(snapshot.running);
    const controlsPending = controlsJob || (job?.op === "recover" && recover);
    const logs = build && read.length === 2;
    const releases = snapshot.releases.map(
      ({ id, created, pin, revisions }) => ({
        id,
        created,
        pin,
        ...(read.length === 2 && { revisions }),
      }),
    );
    return {
      access: {
        manage,
        build,
        recover,
        read,
        edit,
        deploy,
        logs,
        cancel: !!job && controlsJob,
        label: actor.info.label,
        grants: actor.info.grants,
        ...(manage && { links: links() }),
      },
      phase: snapshot.phase,
      running: snapshot.running,
      previous: snapshot.previous,
      active: snapshot.active,
      candidate: snapshot.candidate,
      releases,
      pin: snapshot.pin,
      step: logs ? snapshot.step : "",
      log: logs ? snapshot.log : [],
      config: manage ? snapshot.config : {},
      error:
        snapshot.error &&
        (logs
          ? snapshot.error
          : "Operation failed. Contact the operator for details."),
      frame: controlsLive ? snapshot.frame : null,
      live: controlsLive ? snapshot.live : undefined,
      pending: controlsPending ? snapshot.pending : undefined,
    };
  }
  function update(changes) {
    Object.assign(state, changes);
    for (const send of observers) send(status());
  }
  function progress(line) {
    if (!line.trim()) return;
    const step = /^build\.[a-z-]+$/.test(line) ? line : state.step;
    update({ step, log: [...state.log, line.slice(-1500)].slice(-45) });
  }
  async function make(op, id, signal) {
    const settings = { config: state.config, signal, onProgress: progress };
    const result =
      op === "reproduce"
        ? await reproduce(home, id, settings)
        : { candidate: await build(home, state.active, settings) };
    signal.throwIfAborted();
    const item = await describeRelease(home, result.candidate);
    const releases = [item, ...state.releases.filter((r) => r.id !== item.id)];
    const step =
      op === "build"
        ? "Build complete"
        : result.identical
          ? "Reproduced identical release"
          : "Rebuilt with different release bytes";
    update({ releases, candidate: item.id, step, phase: "ready" });
  }
  async function activate(id, signal, recovery = false) {
    const { dir, browser } = await verify(home, id);
    if (!browser) throw Error("Missing browser artifacts");
    const config = await profile(id);
    if (
      config.workspace !== state.config.workspace ||
      config.ippRoot !== state.config.ippRoot
    )
      throw Error("Release belongs to another workspace");
    signal.throwIfAborted();
    const catalog = await readOptional(join(dir, "authoring.json"));
    const nextSdk = catalog.packages[browser.pin];
    const slot = live?.slot === port + 1 ? port + 2 : port + 1;
    await job.authorize();
    signal.throwIfAborted();
    const next = await launch(home, dir, port, slot, browser, id, signal);
    const timeout = AbortSignal.timeout(options.frameTimeout ?? 90000);
    const abort = AbortSignal.any([signal, timeout]);
    const stopped = new Promise((_, reject) => {
      const stop = () =>
        reject(
          signal.aborted
            ? signal.reason
            : Error("Preview frame deadline expired"),
        );
      if (abort.aborted) stop();
      else abort.addEventListener("abort", stop, { once: true });
    });
    try {
      await Promise.race([next.ready, stopped]);
      next.receipt = Promise.withResolvers();
      pending = next;
      update({ step: "Waiting for the first IPP frame" });
      next.frame = await Promise.race([
        next.receipt.promise,
        stopped,
        next.done.then((e) => {
          throw e;
        }),
      ]);
      await job.authorize();
      signal.throwIfAborted();
      const previous = recovery
        ? null
        : id === state.active
          ? state.previous
          : state.active;
      writeFileSync(file + ".new", JSON.stringify({ active: id, previous }), {
        mode: 0o600,
      });
      renameSync(file + ".new", file);
      const old = live;
      sdk = nextSdk;
      live = next;
      pending = undefined;
      update({
        active: id,
        previous,
        config,
        step: "Retiring previous preview",
        candidate: state.candidate === id ? null : state.candidate,
      });
      next.done.then((error) => lost(next, error));
      await old?.stop();
      if (live === next)
        update({
          phase: "ready",
          step: recovery ? "Recovered previous release" : "Preview ready",
        });
    } finally {
      if (pending === next) pending = undefined;
      if (live !== next) await next.stop();
    }
  }
  async function lost(session, error) {
    if (closed || live !== session) return;
    retired = session.view.ticket;
    live = undefined;
    update({ error: error.message, step: "Preview disconnected" });
    const active = state.active;
    await session.stop();
    await job?.done;
    if (closed || live || job || active !== state.active) return;
    if (state.previous && !recovering)
      start(operator, "recover", state.previous);
    else update({ phase: "failed", error: error.message });
  }
  function permission(actor, op, id) {
    if (op === "build" || op === "reproduce") return actor.require("build");
    if (op === "activate") return actor.require("deploy", id);
    if (["resume", "restart", "rollback", "recover"].includes(op))
      return actor.require("recover");
    throw new AccessDenied();
  }
  function start(actor, op, id) {
    if (job || closed) throw Error("Development operation already running");
    const buildTask = op === "build" || op === "reproduce";
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, actor.signal]);
    recovering = op === "recover";
    job = { controller, op, actor, authorize: () => permission(actor, op, id) };
    update({
      phase: buildTask ? "building" : "starting",
      error: null,
      log: [],
      step: buildTask ? "Freezing build inputs" : "Verifying release",
    });
    job.done = (async () => {
      try {
        if (buildTask) await make(op, id, signal);
        else {
          try {
            await activate(id, signal, recovering);
          } catch (error) {
            if (op !== "resume" || !state.previous || signal.aborted)
              throw error;
            progress(error.message);
            await activate(state.previous, signal, true);
          }
        }
      } catch (error) {
        update({
          phase: "failed",
          step: signal.aborted ? "Cancelled" : "Operation failed",
          error: error.message,
        });
      } finally {
        job = undefined;
        recovering = false;
      }
    })();
  }
  function receipt({ ticket, error, world, pin, drawCalls, sequence }) {
    // A disconnected socket and its server exit can report the same loss.
    if (error && ticket && retired === ticket) return;
    if (error && live && live.view.ticket === ticket) {
      void lost(live, Error(String(error).slice(-2000)));
      return;
    }
    if (!pending || pending.view.ticket !== ticket)
      throw Error("Expired presentation ticket");
    const { view, receipt } = pending;
    if (error) receipt.reject(Error(String(error).slice(-2000)));
    else if (
      world !== view.world ||
      pin !== view.pin ||
      !Number.isSafeInteger(drawCalls) ||
      drawCalls <= 0 ||
      typeof sequence !== "string" ||
      !/^[1-9]\d{0,19}$/.test(sequence)
    )
      receipt.reject(Error("Invalid IPP presentation receipt"));
    else receipt.resolve({ sequence, drawCalls });
  }
  return {
    status,
    view,
    refresh: () => update({}),
    async verifyRelease(id) {
      if (
        !state.releases.some((r) => r.id === id) ||
        !(await verify(home, id)).browser
      )
        throw Error("Select an installed browser release");
    },
    selectedSdk: () => sdk,
    get pid() {
      return live?.pid;
    },
    subscribe(send) {
      observers.add(send);
      send(status());
      return () => observers.delete(send);
    },
    async command(actor, op, params, writing) {
      if (op === "present") {
        const current = job;
        if (pending && params.ticket === pending.view.ticket) {
          if (current.actor === actor) await current.authorize();
          else if (current.op === "recover") await actor.require("recover");
          else await actor.require("manage");
          if (current !== job || current.actor.signal.aborted)
            throw new AccessDenied();
        } else {
          // A report of live failure can trigger automatic recovery.
          await actor.require("recover");
        }
        receipt(params);
      } else if (op === "cancel") {
        const current = job;
        if (current && current.actor === actor) await current.authorize();
        else await actor.require("manage");
        if (!current || current !== job)
          throw Error("No matching operation in progress");
        current.controller.abort(Error("Cancelled by operator"));
      } else {
        const target = () =>
          ({
            activate: params.id,
            reproduce: params.id,
            resume: state.active,
            restart: state.active,
            rollback: state.previous,
          })[op];
        const id = target();
        if (
          op === "activate" &&
          (id === state.active ||
            typeof id !== "string" ||
            !releaseID.test(id) ||
            !state.releases.some((r) => r.id === id))
        )
          throw new AccessDenied();
        await permission(actor, op, id);
        if (op === "build") {
          if (writing()) throw Error("Finish applying the edit first");
        } else if (
          !id ||
          id !== target() ||
          !state.releases.some((r) => r.id === id)
        )
          throw Error("Select an installed release");
        if (op === "resume" && (live || state.phase !== "idle"))
          throw Error("Preview already resumed");
        actor.signal.throwIfAborted();
        start(actor, op, id);
      }
      return { accepted: true };
    },
    async close() {
      closed = true;
      job?.controller.abort(Error("Studio stopped"));
      await job?.done;
      await live?.stop();
    },
  };
}
