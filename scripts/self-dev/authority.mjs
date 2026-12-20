// The policy process belongs to the launcher. Never load it from a candidate,
// a saved release or a path supplied in a Studio request.
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

export class AccessDenied extends Error {
  constructor() {
    super("This Studio session does not have permission for that operation.");
  }
}

function policyService() {
  const path = fileURLToPath(
    new URL("../../target/debug/aos-studio-auth", import.meta.url),
  );
  const child = spawn(path, [], {
    stdio: ["pipe", "pipe", "inherit"],
    env: {},
  });
  const pending = [];
  const stopped = new AbortController();
  const closed = new Promise((resolve) => child.once("close", resolve));
  const fail = () => {
    if (stopped.signal.aborted) return;
    const error = Error(
      "Studio authorization is unavailable. Build aos-studio-auth and restart the launcher.",
    );
    stopped.abort(error);
    child.kill();
    for (const wait of pending.splice(0)) wait.reject(error);
  };
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  child.once("exit", fail);
  createInterface({ input: child.stdout })
    .on("line", (line) => {
      if (!pending.length || !["true", "false"].includes(line)) return fail();
      const wait = pending.shift();
      if (line === "true") wait.resolve();
      else wait.reject(new AccessDenied());
    })
    .once("close", fail);
  return {
    signal: stopped.signal,
    async request(message) {
      stopped.signal.throwIfAborted();
      if (pending.length >= 128) throw Error("Studio authorization is busy");
      const wait = Promise.withResolvers();
      pending.push(wait);
      child.stdin.write(JSON.stringify(message) + "\n");
      const timer = setTimeout(fail, 5000);
      try {
        await wait.promise;
      } finally {
        clearTimeout(timer);
      }
    },
    close() {
      fail();
      return closed;
    },
  };
}

const key = (header) => createHash("sha256").update(header).digest("hex");

function validTarget(action, target) {
  if (typeof target !== "string") return false;
  if (action === "deploy") return /^[a-f0-9]{64}$/.test(target);
  if (action === "read" || action === "edit")
    return target === "aos" || target === "ipp";
  return (
    ["observe", "manage", "build", "recover"].includes(action) &&
    target === "installation"
  );
}

// Subjects and immutable grants last for one launcher run. Replacing a grant
// requires a new link. Revocation invalidates every copy of the old link.
export async function authority() {
  const policy = policyService();
  const sessions = new Map();
  function create(id, label, grants) {
    const code = randomBytes(32).toString("base64url");
    const revoked = new AbortController();
    const signal = AbortSignal.any([policy.signal, revoked.signal]);
    // This projection drives the UI and filters subscriptions. Mutating
    // operations always consult the live policy over the private channel.
    const can = (role, target = "installation") =>
      !signal.aborted &&
      validTarget(role, target) &&
      (id === "operator" ||
        grants.some((g) => g.role === role && g.target === target));
    const session = {
      id,
      signal,
      can,
      info: { id, label, grants },
      async require(action, target = "installation") {
        if (signal.aborted || !validTarget(action, target))
          throw new AccessDenied();
        await policy.request({ op: "check", subject: id, action, target });
        if (signal.aborted) throw new AccessDenied();
      },
    };
    sessions.set(key("Bearer " + code), { session, revoked });
    return { code, session };
  }
  const { code, session: operator } = create("operator", "Local operator", []);
  try {
    await operator.require("manage");
  } catch (error) {
    await policy.close();
    throw error;
  }
  return {
    operator,
    code,
    authenticate(header = "") {
      const session = sessions.get(key(header))?.session;
      if (session && !session.signal.aborted) return session;
    },
    links() {
      return Array.from(
        sessions.values(),
        ({ session }) => session.info,
      ).filter(({ id }) => id !== operator.id);
    },
    async issue(caller, { label, grants }, verifyRelease) {
      await caller.require("manage");
      if (
        typeof label !== "string" ||
        !label.trim() ||
        label.length > 80 ||
        !Array.isArray(grants) ||
        !grants.length ||
        grants.length > 7 ||
        sessions.size > 64
      )
        throw Error("Expected a label and a limited set of grants");
      const seen = new Set();
      for (const item of grants) {
        const { role, target, revision } = item ?? {};
        if (
          typeof role !== "string" ||
          typeof target !== "string" ||
          revision !== 1 ||
          Object.keys(item).length !== 3 ||
          !["read", "edit", "deploy", "recover", "build"].includes(role)
        )
          throw Error("Invalid role or revision");
        const project = role === "read" || role === "edit";
        if (!validTarget(role, target)) throw Error("Invalid grant target");
        const name = project ? role + "." + target : role;
        if (seen.has(name)) throw Error("Duplicate grant");
        seen.add(name);
        if (role === "deploy") await verifyRelease(target);
      }
      const recipient = randomUUID();
      await policy.request({
        op: "issue",
        subject: caller.id,
        recipient,
        grants,
      });
      return {
        id: recipient,
        code: create(recipient, label.trim(), grants).code,
      };
    },
    async revoke(caller, id) {
      await caller.require("manage");
      for (const [digest, { session, revoked }] of sessions) {
        if (session.id !== id || session === operator) continue;
        sessions.delete(digest);
        revoked.abort(new AccessDenied());
        await policy.request({
          op: "revoke",
          subject: caller.id,
          recipient: id,
        });
        return;
      }
      throw Error("Unknown development link");
    },
    close: policy.close,
  };
}
