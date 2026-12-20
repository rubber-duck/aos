import { fork } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { verify } from "./release.mjs";

function killGroup(child) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

// A display process owns its host, renderer and optional X11 window. Observe
// exits independently of the actor system being replaced.
async function start(home, id, selected, display, authorize) {
  const { dir, pin, screen } = await verify(home, id);
  await authorize();
  const state = await mkdtemp(join(home, "session-"));
  const child = fork(
    new URL("session.mjs", import.meta.url),
    [dir, state, String(selected), display ? "window" : "offscreen"],
    {
      detached: true,
      execArgv: [],
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    },
  );
  const done = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", (error) => resolve({ error }));
  }).then(async (result) => {
    killGroup(child);
    await rm(state, { recursive: true, force: true });
    return result;
  });
  async function stop() {
    const timer = setTimeout(() => killGroup(child), 3000);
    if (child.connected) child.send("stop", () => {});
    await done;
    clearTimeout(timer);
  }
  function nextFrame() {
    return new Promise((resolve, reject) => {
      const finish = (error, frame) => {
        clearTimeout(timer);
        child.off("exit", exit);
        child.off("error", finish);
        child.off("message", receive);
        if (error) reject(error);
        else resolve(frame);
      };
      const exit = () => finish(Error("Exited before frame confirmation"));
      const receive = (frame) => {
        if (
          frame.event !== "frame" ||
          !(frame.drawCalls > 0) ||
          ![0, 1, 2].includes(frame.selected)
        )
          finish(Error("Invalid frame confirmation"));
        else finish(null, frame);
      };
      const timer = setTimeout(
        () => finish(Error("Frame deadline expired")),
        30000,
      );
      child.once("exit", exit);
      child.once("error", finish);
      child.once("message", receive);
    });
  }
  try {
    const frame = await nextFrame();
    if (frame.selected !== selected) throw Error("Selection was not restored");
    return { child, id, pin, screen, frame, done, stop, nextFrame };
  } catch (error) {
    await stop();
    throw error;
  }
}

export function launcher(
  home,
  { operator, display = false, report = () => {} },
) {
  const file = join(home, "active.json");
  let saved = { active: null, previous: null, selected: 0 };
  try {
    saved = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  function save(next) {
    writeFileSync(`${file}.new`, JSON.stringify(next), { mode: 0o600 });
    renameSync(`${file}.new`, file);
    saved = next;
  }
  let live;
  // Serialize switches and recovery. No fallback loop if the previous
  // release also fails. The next action then belongs to the operator.
  let pending = Promise.resolve();
  function serial(action) {
    const result = pending.then(action);
    pending = result.catch(() => {});
    return result;
  }
  function status() {
    return {
      ...saved,
      running: live?.id ?? null,
      pid: live?.child.pid,
      pin: live?.pin,
      screen: live?.screen,
      frame: live?.frame,
    };
  }
  async function activate(id, operation) {
    const recovery = operation === "fallback";
    const authorize = () =>
      operation === "activate"
        ? operator.require("deploy", id)
        : operator.require("recover");
    await authorize();
    const old = live;
    const candidate = await start(home, id, saved.selected, display, authorize);
    try {
      await authorize();
      // The old instance stays interactive while the candidate starts.
      if (candidate.frame.selected !== saved.selected)
        throw Error("Selection changed during startup. Retry activation.");
      const previous = recovery
        ? null
        : id === saved.active
          ? saved.previous
          : saved.active;
      save({ ...saved, active: id, previous });
    } catch (error) {
      await candidate.stop();
      throw error;
    }
    live = candidate;
    candidate.child.on("message", (frame) => {
      if (live !== candidate || frame.event !== "frame") return;
      candidate.frame = frame;
      if (frame.selected !== saved.selected)
        save({ ...saved, selected: frame.selected });
    });
    candidate.done
      .then((exit) =>
        serial(async () => {
          if (live !== candidate) return;
          live = undefined;
          if (exit.code === 0) return report({ event: "closed", id });
          report({ event: "failed", id, exit });
          if (saved.previous) {
            const restored = await activate(saved.previous, "fallback");
            report({ event: "recovered", ...restored });
          }
        }),
      )
      .catch((error) =>
        report({ event: "recovery-failed", error: error.message }),
      );
    await old?.stop();
    return status();
  }
  return {
    status,
    activate: (id) => serial(() => activate(id, "activate")),
    rollback: () =>
      serial(() => {
        if (!saved.previous) throw Error("No previous release");
        return activate(saved.previous, "rollback");
      }),
    resume: () =>
      serial(async () => {
        if (!saved.active) return status();
        try {
          return await activate(saved.active, "resume");
        } catch (error) {
          if (!saved.previous) throw error;
          report({ event: "failed", id: saved.active, error: error.message });
          return activate(saved.previous, "fallback");
        }
      }),
    press: (index) =>
      serial(async () => {
        if (!live || display || ![0, 1, 2].includes(index))
          throw Error("Expected an offscreen color index 0, 1 or 2");
        const next = live.nextFrame();
        live.child.send(index);
        await next;
        return status();
      }),
    close: () =>
      serial(async () => {
        const current = live;
        live = undefined;
        await current?.stop();
      }),
  };
}
