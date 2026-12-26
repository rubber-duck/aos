import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";

async function socket(endpoint) {
  const ws = new WebSocket(endpoint);
  ws.binaryType = "arraybuffer";
  const queue = [];
  let waiter;
  ws.addEventListener("message", ({ data }) => {
    const value =
      typeof data === "string" ? JSON.parse(data) : Buffer.from(data);
    if (waiter) {
      const resolve = waiter;
      waiter = undefined;
      resolve(value);
    } else queue.push(value);
  });
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  return {
    ws,
    send: (value) => ws.send(JSON.stringify(value)),
    next: () =>
      queue.length
        ? Promise.resolve(queue.shift())
        : new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              waiter = undefined;
              reject(new Error("socket timeout"));
            }, 15000);
            waiter = (value) => {
              clearTimeout(timer);
              resolve(value);
            };
          }),
  };
}
async function pipe(endpoint, name, operation, bytes) {
  const s = await socket(endpoint);
  try {
    s.send({ channel: "pipe", name, operation });
    if (operation === "write" || operation === "read-wait") {
      assert.deepEqual(await s.next(), { ready: true });
      if (operation === "write") s.ws.send(bytes);
    }
    const result = await s.next();
    if (result.error) throw new Error(result.error);
    return result;
  } finally {
    s.ws.close();
  }
}
async function drain(endpoint, name) {
  const buffers = [];
  for (;;) {
    const value = await pipe(endpoint, name, "read-wait");
    if (Buffer.isBuffer(value)) buffers.push(value);
    else if (value.eof) return Buffer.concat(buffers);
  }
}
async function fixture(run, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "aos-os-"));
  const child = spawn(
    "target/debug/aos-native",
    [
      "source",
      "--root",
      root,
      "--processes",
      "--process-fixture",
      resolve("crates/aos-native/tests/fixtures/process.mjs"),
      ...(options.sandbox
        ? [
            "--process-sandbox-fixture",
            resolve("crates/aos-native/tests/fixtures/sandbox.mjs"),
          ]
        : []),
      ...(options.resources ? ["--sandbox-resources"] : []),
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        AOS_TEST_HOST_SECRET: "not-a-secret",
        ...options.environment,
      },
    },
  );
  let errors = "";
  child.stderr.on("data", (b) => {
    errors += b;
  });
  let control;
  try {
    const lines = createInterface({ input: child.stdout });
    const first = await lines[Symbol.asyncIterator]().next();
    assert.equal(first.done, false, errors);
    const endpoint = JSON.parse(first.value).endpoint;
    control = await socket(endpoint);
    control.send({
      channel: "control",
      version: "aos/0.3",
      namespace: "/client",
      instance: "client-test",
      mount_alias: "/disk",
    });
    const peer = await control.next();
    const native = (name) => name.replace(/^\/disk\//, `${peer.namespace}/`);
    let id = 0;
    const send = (to, type, payload = {}) => {
      const key = String(++id);
      payload = structuredClone(payload);
      if (payload.name) payload.name = native(payload.name);
      if (payload.stream?.name)
        payload.stream.name = native(payload.stream.name);
      control.send({
        id: key,
        from: { id: "client-test:1", address: "/client/driver" },
        to: native(to),
        correlation: key,
        causation: null,
        reply_to: null,
        message: { type, payload },
      });
      return key;
    };
    const call = async (to, type, payload = {}) => {
      const key = send(to, type, payload);
      const result = await control.next();
      assert.equal(result.reply_to, key);
      if (result.message.type === "error")
        throw new Error(JSON.stringify(result.message.payload));
      return result.message.payload;
    };
    await run({ call, send, endpoint, native, control, root });
  } finally {
    control?.ws.close();
    child.kill();
    await new Promise((resolve) => child.once("close", resolve));
    await rm(root, { recursive: true, force: true });
  }
}
test(
  "exit wakes concurrent waits while silent pipes and control stay independent",
  { timeout: 15000 },
  async () =>
    fixture(async ({ call, send, endpoint, native, control }) => {
      const child = await call("/source/os/process", "process.open", {
        profile: "fixture",
        args: ["hang"],
      });
      const output = native(child.stdout.name);
      const abandoned = await socket(endpoint);
      abandoned.send({ channel: "pipe", name: output, operation: "read-wait" });
      assert.deepEqual(await abandoned.next(), { ready: true });
      const closed = new Promise((resolve) =>
        abandoned.ws.addEventListener("close", resolve),
      );
      abandoned.ws.close();
      await closed;
      // An abandoned reader must release its lock. An ordinary bounded read
      // remains available for clients that explicitly need a pending result.
      assert.deepEqual(await pipe(endpoint, output, "read"), { pending: true });
      const silent = await socket(endpoint);
      try {
        silent.send({ channel: "pipe", name: output, operation: "read-wait" });
        assert.deepEqual(await silent.next(), { ready: true });
        const waiters = new Set([
          send(child.address, "process.wait", { timeoutMs: 10000 }),
          send(child.address, "process.wait", { timeoutMs: 10000 }),
        ]);
        assert.deepEqual(await call(child.address, "process.status"), {
          running: true,
        });
        assert.deepEqual(
          await call(child.address, "process.wait", { timeoutMs: 400 }),
          { running: true },
        );
        waiters.add(send(child.address, "process.terminate"));
        for (let i = 0; i < 3; i++) {
          const reply = await control.next();
          assert.ok(waiters.delete(reply.reply_to));
          assert.equal(reply.message.payload.exit.reason, "terminated");
        }
        assert.deepEqual(await silent.next(), { eof: true });
        const late = await call(child.address, "process.wait", {
          timeoutMs: 10000,
        });
        assert.equal(late.exit.reason, "terminated");
      } finally {
        silent.ws.close();
        await call(child.address, "process.close");
      }
    }),
);
test(
  "generic process streams across hosts: binary input, independent outputs, EOF, exit and cleanup",
  { timeout: 30000 },
  async () =>
    fixture(async ({ call, endpoint, native }) => {
      const handle = await call("/source/os/process", "process.open", {
        profile: "fixture",
      });
      for (const name of ["stdin", "stdout", "stderr"])
        assert.ok(handle[name].name.startsWith("/disk/"));
      const resolved = await call("/source/_streams", "resolve", handle.stdin);
      assert.equal(resolved.endpoint, endpoint);
      const output = drain(endpoint, native(handle.stdout.name));
      const errors = drain(endpoint, native(handle.stderr.name));
      const bytes = Buffer.alloc(700000);
      for (let n = 0; n < bytes.length; n++) bytes[n] = n % 256;
      for (let n = 0; n < bytes.length; n += 32768)
        await pipe(
          endpoint,
          native(handle.stdin.name),
          "write",
          bytes.subarray(n, n + 32768),
        );
      await pipe(endpoint, native(handle.stdin.name), "close");
      assert.deepEqual(await output, bytes);
      assert.equal((await errors).toString(), "stdin reached EOF\n");
      const status = await call(handle.address, "process.wait", {
        timeoutMs: 5000,
      });
      assert.equal(status.exit.code, 7);
      assert.equal(status.exit.success, false);
      await call(handle.address, "process.close");
      await assert.rejects(
        () => call("/source/_streams", "resolve", handle.stdout),
        /unknown/,
      );
      const timed = await call("/source/os/process", "process.open", {
        profile: "fixture",
        args: ["hang"],
        timeoutMs: 100,
      });
      const timedStatus = await call(timed.address, "process.wait", {
        timeoutMs: 5000,
      });
      assert.equal(timedStatus.exit.reason, "timed-out");
      await call(timed.address, "process.close");
      const cancelled = await call("/source/os/process", "process.open", {
        profile: "fixture",
        args: ["hang"],
      });
      assert.equal(
        (await call(cancelled.address, "process.terminate")).exit.reason,
        "terminated",
      );
      await call(cancelled.address, "process.close");
      if (process.platform === "linux") {
        const command = await call("/source/os/process", "process.open", {
          profile: "fixture",
          args: ["descendant"],
        });
        const frame = await pipe(
          endpoint,
          native(command.stdout.name),
          "read-wait",
        );
        const pid = Number(frame.toString());
        assert.ok(pid > 0);
        await call(command.address, "process.terminate");
        for (let n = 0; n < 100; n++) {
          const status = await readFile(`/proc/${pid}/status`, "utf8").catch(
            () => null,
          );
          if (status === null || /^State:\s+Z/m.test(status)) break;
          assert.ok(n < 99, "descendant survived process-group termination");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await call(command.address, "process.close");
      }
      for (const profile of ["cargo", "git"]) {
        const command = await call("/source/os/process", "process.open", {
          profile,
          args: ["--version"],
        });
        const outcome = await call(command.address, "process.wait", {
          timeoutMs: 5000,
        });
        // Deliberately read after exit: status must not discard captured output.
        const text = await drain(endpoint, native(command.stdout.name));
        assert.match(text.toString(), new RegExp(profile));
        assert.equal(outcome.exit.success, true);
        await call(command.address, "process.close");
      }
    }),
);
test(
  "readonly filesystem grants independent scratch, removes it on close or peer disconnect",
  { timeout: 15000 },
  async () =>
    fixture(async ({ call, endpoint, control, native }) => {
      const tmp = await call("/source/filesystem", "tmp");
      const upload = await call("/source/_streams", "create-upload", {
        size: 4,
      });
      const s = await socket(endpoint);
      s.send({ channel: "upload", name: native(upload.name) });
      await s.next();
      s.ws.send(Buffer.from("test"));
      await s.next();
      s.send({ status: "end", bytes: 4 });
      await s.next();
      s.ws.close();
      await call(tmp.address, "write", { entry: "hello.txt", stream: upload });
      assert.equal(
        (await call(tmp.address, "stat", { entry: "hello.txt" })).bytes,
        4,
      );
      assert.equal(
        (await call("/source/filesystem", "stat", { entry: "hello.txt" }))
          .exists,
        false,
      );
      await call(tmp.address, "tmp.close");
      await assert.rejects(
        () => call(tmp.address, "health"),
        /not found|unknown|route|destination/,
      );
      const abandoned = await call("/source/filesystem", "tmp");
      control.ws.close();
      await new Promise((resolve) => setTimeout(resolve, 250));
      const second = await socket(endpoint);
      second.send({
        channel: "control",
        version: "aos/0.3",
        namespace: "/second",
        instance: "second-test",
        mount_alias: "/source",
      });
      await second.next();
      second.send({
        id: "check",
        from: { id: "second-test:1", address: "/second/driver" },
        to: native(abandoned.address),
        correlation: "check",
        causation: null,
        reply_to: null,
        message: { type: "health", payload: {} },
      });
      assert.equal((await second.next()).message.type, "error");
      second.ws.close();
    }),
);

test("required Linux sandbox blocks host access and preserves raw streams", {
  timeout: 45000,
  skip: process.platform !== "linux",
}, async () => {
  const server = net.createServer((s) => s.end());
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await fixture(
      async ({ call, endpoint, native, root }) => {
        const caps = await call("/source/os/process", "process.capabilities");
        assert.equal(caps.sandbox.backend, "bubblewrap");
        assert.equal(caps.profiles["sandbox-fixture"].required, true);
        const sentinel = join(root, "host-only");
        await writeFile(sentinel, "must stay outside");
        const handle = await call("/source/os/process", "process.open", {
          profile: "sandbox-fixture",
          args: [
            "probe",
            sentinel,
            String(server.address().port),
            String(process.pid),
          ],
        });
        const state = await call(handle.address, "get-state");
        assert.equal(state.state.isolation.enforced, true);
        assert.equal(state.state.cwd, "/work");
        const errors = drain(endpoint, native(handle.stderr.name));
        const output = await drain(endpoint, native(handle.stdout.name));
        const checks = JSON.parse(output.toString());
        for (const [k, v] of Object.entries(checks)) assert.equal(v, true, k);
        assert.equal((await errors).toString(), "");
        await call(handle.address, "process.close");
        for (const extra of [{ directory: ".." }, { sandbox: "unrestricted" }])
          await assert.rejects(
            () =>
              call("/source/os/process", "process.open", {
                profile: "sandbox-fixture",
                ...extra,
              }),
            /invalid|schema|additional/i,
          );
        const echo = await call("/source/os/process", "process.open", {
          profile: "sandbox-fixture",
          args: ["echo"],
        });
        const bytes = Buffer.from("named stream — 💡\n".repeat(8000));
        const out = drain(endpoint, native(echo.stdout.name)),
          err = drain(endpoint, native(echo.stderr.name));
        for (let n = 0; n < bytes.length; n += 32768)
          await pipe(
            endpoint,
            native(echo.stdin.name),
            "write",
            bytes.subarray(n, n + 32768),
          );
        await pipe(endpoint, native(echo.stdin.name), "close");
        assert.deepEqual(await out, bytes);
        assert.equal((await err).toString(), "sandbox stdin EOF\n");
        await call(echo.address, "process.close");
        const tree = await call("/source/os/process", "process.open", {
          profile: "sandbox-fixture",
          args: ["descendant"],
        });
        const treeState = await call(tree.address, "get-state");
        const outer = treeState.state.pid;
        await pipe(endpoint, native(tree.stdout.name), "read");
        await call(tree.address, "process.terminate");
        assert.equal(
          await readFile(`/proc/${outer}/status`, "utf8").catch(() => null),
          null,
        );
        assert.deepEqual(
          await pipe(endpoint, native(tree.stdout.name), "read"),
          { eof: true },
        );
        await call(tree.address, "process.close");
      },
      { sandbox: true },
    );
  } finally {
    server.close();
  }
});

test("required sandbox never falls back when its backend is absent", {
  timeout: 15000,
  skip: process.platform !== "linux",
}, async () => {
  await fixture(
    async ({ call }) => {
      const caps = await call("/source/os/process", "process.capabilities");
      assert.equal(caps.sandbox.supported, false);
      await assert.rejects(
        () =>
          call("/source/os/process", "process.open", {
            profile: "sandbox-fixture",
            args: ["echo"],
          }),
        /Executable not found: bwrap/,
      );
    },
    { sandbox: true, environment: { PATH: "/nonexistent-aos-test-path" } },
  );
});

test("sandbox resource limits apply to the whole process tree and are cleaned up", {
  timeout: 30000,
  skip: process.platform !== "linux",
}, async (t) => {
  await fixture(
    async ({ call, endpoint, native }) => {
      const caps = await call("/source/os/process", "process.capabilities");
      if (!caps.sandbox.resourceLimits.candidateAvailable) {
        t.skip(
          "systemd user manager unavailable; required profiles fail closed",
        );
        return;
      }
      const handle = await call("/source/os/process", "process.open", {
        profile: "sandbox-fixture",
        args: ["descendant"],
      });
      const state = await call(handle.address, "get-state");
      const member = await readFile(`/proc/${state.state.pid}/cgroup`, "utf8");
      const path = `/sys/fs/cgroup${member.trim().split("::")[1]}`;
      assert.equal(
        (await readFile(`${path}/memory.max`, "utf8")).trim(),
        "536870912",
      );
      assert.equal((await readFile(`${path}/pids.max`, "utf8")).trim(), "64");
      await pipe(endpoint, native(handle.stdout.name), "read");
      assert.ok(
        (await readFile(`${path}/cgroup.procs`, "utf8")).trim().split("\n")
          .length >= 3,
      );
      await call(handle.address, "process.close");
      for (let n = 0; n < 100; n++) {
        const remaining = await readFile(`${path}/cgroup.procs`, "utf8").catch(
          () => null,
        );
        if (remaining === null || remaining.trim() === "") return;
        assert.ok(n < 99, "resource scope retained children");
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    { sandbox: true, resources: true },
  );
});
