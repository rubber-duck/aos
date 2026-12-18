import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runSession } from "./benchmark-session.mjs";
import { connect, host } from "./semantic-transport.mjs";

test("completion timestamps survive early arrival and waiters match their own request", async (t) => {
  let wire;
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      super();
      wire = this;
      queueMicrotask(() => this.onopen());
    }
    send() {
      this.onmessage({
        data: JSON.stringify({ channel: "control", namespace: "/js" }),
      });
    }
    complete(request) {
      this.onmessage({
        data: JSON.stringify({
          message: { type: "review-complete", payload: { request } },
        }),
      });
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event("close"));
    }
  }
  const original = globalThis.WebSocket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  globalThis.WebSocket = Socket;
  const peer = await connect("ws://localhost");
  wire.complete("early");
  const beforeWait = performance.now();
  const event = await peer.waitForCompletion("early");
  assert.ok(peer.receivedAt(event) <= beforeWait);
  const late = peer.waitForCompletion("late");
  wire.complete("unrelated");
  wire.complete("late");
  assert.equal(await late, peer.events[2]);
  await assert.rejects(
    peer.waitForCompletion("early", { since: 1, timeoutMs: 1 }),
    /deadline/,
  );
  peer.close();
});

test("The session transport reports host disconnection without a task deadline", {
  timeout: 90000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "aos-session-disconnect-"));
  let runtime, client;
  try {
    runtime = await host([
      "js",
      "--root",
      root,
      "--state",
      join(root, "state"),
      "--mode",
      "serve-fixture",
    ]);
    client = await connect(runtime.endpoint);
    assert.equal(client.connected, true);
    const disconnected = assert.rejects(
      client.waitForCompletion("never-started"),
      /connection closed/,
    );
    await runtime.close();
    await disconnected;
    assert.equal(client.connected, false);
  } finally {
    client?.close();
    if (runtime) await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Both benchmark variants expose the same full harness, differing only in language actors", {
  timeout: 180000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "aos-full-harness-root-"));
  const output = await mkdtemp(join(tmpdir(), "aos-full-harness-evidence-"));
  const reports = [];
  try {
    await writeFile(
      join(root, "main.ts"),
      "export function answer(): number { return 42; }\n",
    );
    await writeFile(
      join(root, "tsconfig.json"),
      '{"compilerOptions":{"strict":true},"include":["*.ts"]}',
    );
    await writeFile(
      join(root, "image.png"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1kAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    for (const profile of ["fs", "language"]) {
      const report = await runSession({
        root,
        output: join(output, profile),
        profile,
        fixture: true,
        prompt: "full-harness-fixture",
      });
      assert.equal(
        report.status,
        "completed",
        JSON.stringify({
          completion: report.completion,
          trace: report.trace.slice(-8),
        }),
      );
      assert.equal(report.environment.harness, "full-aos-v2");
      assert.ok(
        report.trace.some((t) => t.kind === "tool_result" && t.imageBytes > 0),
      );
      assert.ok(
        report.trace.some(
          (t) =>
            t.kind === "tool_result" &&
            t.tool === "process_poll" &&
            t.result.exit?.success,
        ),
      );
      const actors = report.trace
        .filter(
          (t) =>
            t.kind === "inbox_message" &&
            t.envelope.sender.address.endsWith("/_events"),
        )
        .map((t) => t.envelope);
      assert.ok(actors.length > 0);
      const remaining = report.trace
        .filter((t) => t.kind === "tool_result" && t.tool === "process_start")
        .at(-1);
      const pid = Number(
        report.trace
          .filter(
            (t) =>
              t.kind === "tool_result" &&
              t.result?.session === remaining.result.session,
          )
          .map((t) => t.result.stdout?.text ?? "")
          .join("")
          .trim(),
      );
      assert.ok(Number.isInteger(pid) && pid > 0);
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      reports.push(report);
    }
    const common = (report) =>
      report.config.tools.filter((t) => !t.name.startsWith("typescript_"));
    assert.deepEqual(common(reports[0]), common(reports[1]));
    assert.equal(
      reports[0].config.instructions,
      reports[1].config.instructions,
    );
    assert.deepEqual(
      reports[0].environment.processProfiles,
      reports[1].environment.processProfiles,
    );
    assert.deepEqual(reports[0].environment.excludedPackages, [
      "@rust",
      "@python",
      "@typescript",
    ]);
    assert.deepEqual(reports[1].environment.excludedPackages, []);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(output, { recursive: true, force: true });
  }
});

test("Tool calls continue beyond former limits and trace capture does not stop work", {
  timeout: 240000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "aos-uncapped-root-"));
  const output = await mkdtemp(join(tmpdir(), "aos-uncapped-evidence-"));
  try {
    await writeFile(
      join(root, "large.txt"),
      `${"real filesystem content".padEnd(110, ".")}\n`.repeat(200),
    );
    const prompt = "uncapped-session-fixture";
    const report = await runSession({ root, output, fixture: true, prompt });
    assert.equal(report.status, "completed", report.error);
    assert.equal(report.metrics.toolCalls, 1002);
    assert.equal(report.metrics.toolErrors, 1);
    assert.deepEqual(report.metrics.byTool, { read_file: 1002 });
    assert.equal(report.metrics.tokens.totalTokens, 100);
    assert.ok(report.traceDropped > 0);
    assert.ok(report.traceBytes <= 16 * 1024 * 1024);
    assert.ok(report.metrics.resultBytes > report.traceBytes);
    assert.ok(
      report.trace.filter((r) => r.kind === "tool_result").length < 1002,
    );
    assert.equal(report.trace[0].text, prompt);
    assert.equal(Object.hasOwn(report.config, "toolLimit"), false);
    const input = JSON.parse(
      await readFile(join(output, "input.json"), "utf8"),
    );
    assert.equal(input.prompt, prompt);
    for (const removed of ["toolLimit", "timeoutMs", "guidance"])
      assert.equal(Object.hasOwn(input, removed), false);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(output, { recursive: true, force: true });
  }
});

test("A forbidden backend tool stops the session and exports its failure", {
  timeout: 120000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "aos-benchmark-failure-"));
  const output = await mkdtemp(join(tmpdir(), "aos-benchmark-evidence-"));
  try {
    const report = await runSession({
      root,
      output,
      fixture: true,
      prompt: "forbidden-tool-fixture",
    });
    assert.equal(report.status, "failed");
    assert.equal(report.completion.status, "failed");
    assert.match(report.error, /Unexpected non-AOS tool activity/);
    assert.ok(
      report.trace.some(
        (r) => r.kind === "forbidden_tool" && r.item.tool === "forbidden",
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(output, { recursive: true, force: true });
  }
});

for (const writable of [true, false])
  test(`Codex benchmark binds real language/filesystem actors, captures usage and respects writable=${writable}`, {
    timeout: 120000,
  }, async () => {
    const root = await mkdtemp(join(tmpdir(), "aos-benchmark-root-"));
    const output = await mkdtemp(join(tmpdir(), "aos-benchmark-evidence-"));
    try {
      await writeFile(
        join(root, "main.ts"),
        "export function answer(): number { return 42; }\n",
      );
      await writeFile(
        join(root, "tsconfig.json"),
        '{"compilerOptions":{"strict":true},"include":["*.ts"]}',
      );
      const report = await runSession({
        root,
        output,
        profile: "language",
        writable,
        fixture: true,
        prompt: "benchmark-binding-fixture",
      });
      assert.equal(report.status, "completed", JSON.stringify(report));
      assert.equal(report.metrics.tokens.totalTokens, 100);
      assert.equal(report.metrics.toolCalls, writable ? 6 : 4);
      assert.equal(report.metrics.toolErrors, 0);
      assert.ok(
        report.trace.some(
          (r) => r.kind === "tool_request" && r.arguments.file === "main.ts",
        ),
      );
      assert.equal(
        report.config.tools.some((t) => t.name === "write_file"),
        writable,
      );
      assert.equal(
        report.config.tools.some((t) => t.name === "typescript_apply_edit"),
        writable,
      );
      assert.ok(
        !report.config.tools.some((t) => t.name.includes("lsp_request")),
      );
      assert.ok(
        !report.config.tools.some((t) => t.name === "typescript_get_state"),
      );
      assert.equal(
        report.config.tools.some((t) => t.name === "typescript_rename"),
        writable,
      );
      assert.match(
        await readFile(join(root, "main.ts"), "utf8"),
        writable ? /43/ : /42/,
      );
      const events = JSON.parse(
        await readFile(join(output, "events.json"), "utf8"),
      );
      assert.ok(
        events.some((e) =>
          JSON.stringify(e.message).includes("codex.tool-request"),
        ),
      );
      assert.ok(events.some((e) => e.message.message.type === "state-changed"));
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(output, { recursive: true, force: true });
    }
  });

test("Report export preserves completion, usage and received pages on a later failure", async () => {
  const { collectSessionReport } = await import("./benchmark-session.mjs");
  const output = await mkdtemp(join(tmpdir(), "aos-report-recovery-"));
  try {
    const first = {
      status: "completed",
      text: "Done",
      usage: { total: { totalTokens: 42 } },
      toolMetrics: { toolCalls: 1 },
      trace: [{ result: "x".repeat(70000) }],
      nextOffset: 1,
    };
    const client = {
      call: async (_address, _type, { offset }) => {
        if (offset) throw Error("export interrupted");
        return { stream: { name: "page" } };
      },
      stream: async () => JSON.stringify(first),
    };
    await assert.rejects(
      collectSessionReport({
        client,
        address: "/js/claude",
        output,
        report: {
          completion: { status: "completed" },
          metrics: { taskMs: 123 },
          trace: [],
        },
      }),
      /export interrupted/,
    );
    const saved = JSON.parse(
      await readFile(join(output, "report.json"), "utf8"),
    );
    assert.equal(saved.status, "completed");
    assert.equal(saved.metrics.tokens.totalTokens, 42);
    assert.equal(saved.metrics.taskMs, 123);
    assert.equal(saved.export.complete, false);
    assert.equal(saved.export.nextOffset, 1);
    assert.equal(
      JSON.parse(await readFile(join(output, "report-pages.jsonl"), "utf8"))
        .page.trace[0].result.length,
      70000,
    );
    assert.equal(await readFile(join(output, "answer.txt"), "utf8"), "Done");
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});
