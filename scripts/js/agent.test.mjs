import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { argumentsFor } from "../../packages/claude/policy.ts";
import { connect, host } from "./semantic-transport.mjs";

const profiles = [
  "codex",
  "codex-voice",
  "claude",
  "claude-stream",
  "agy",
  "muse",
];
const live = process.env.AOS_AGENT_LIVE === "1";
test(`AGY and Muse complete ${live ? "live" : "fixture"} reviews through the sandboxed AOS MCP bridge`, {
  timeout: live ? 420000 : 120000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "aos-agent-"));
  let runtime, client;
  try {
    const canary = join(directory, "canary.txt");
    const token = randomUUID();
    await writeFile(canary, token);
    runtime = await host([
      "js",
      "--root",
      directory,
      "--state",
      join(directory, "state"),
      "--mode",
      live ? "serve" : "serve-fixture",
      ...["@rust", "@python", "@ipp", "@typescript", "@aos/voice"].flatMap(
        (n) => ["--exclude-package", n],
      ),
    ]);
    client = await connect(runtime.endpoint);
    const caps = await client.call("/js/os/process", "process.capabilities");
    for (const name of profiles) {
      assert.equal(caps.profiles[name].required, true);
      assert.equal(caps.profiles[name].network.mode, live ? "https" : "denied");
    }
    for (const provider of ["agy", "muse"]) {
      const address = "/js/" + provider;
      await client.call("/js/_packages", "packages.spawn", {
        name: "@aos/" + provider,
        version: "^1.0.0",
        address,
        options: {
          processService: "/js/os/process",
          filesystem: "/js/filesystem",
        },
      });
      await client.call(address + "/_events", "subscribe");
      const requests = [];
      const prompts = live
        ? [
            "Use the aos MCP read_file tool (file_path: canary.txt). Return its exact contents.",
          ]
        : [canary, "fail", canary];
      for (const prompt of prompts) {
        requests.push(
          (await client.call(address, "review", { prompt })).request,
        );
      }
      for (const [index, id] of requests.entries()) {
        let done;
        for (let i = 0; i < (live ? 6200 : 500) && !done; i++) {
          done = client.events.find(
            (e) =>
              e.message.type === "review-complete" &&
              e.message.payload.request === id,
          )?.message.payload;
          if (!done) await new Promise((resolve) => setTimeout(resolve, 30));
        }
        assert.ok(done, "missing " + provider + " outcome");
        assert.equal(
          done.status,
          index === 1 ? "failed" : "completed",
          JSON.stringify(done),
        );
        if (index !== 1) {
          if (live)
            assert.ok(
              done.text.includes(token),
              "provider did not return the canary",
            );
          else assert.equal(done.text, `1: ${token}`);
          assert.ok(
            client.events.some(
              (e) =>
                e.causation === id &&
                e.message.payload.phase === provider + ".tool-request" &&
                e.message.payload.data.tool === "read_file",
            ),
            "missing AOS file operation",
          );
        }
        assert.equal(
          (await client.call(address, "work.get", { id })).status,
          done.status,
        );
      }
    }
  } finally {
    client?.close();
    await runtime?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("every agent process profile requires isolation at launch", {
  skip: process.platform !== "linux",
  timeout: 180000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "aos-provider-sandbox-"));
  const args = [
    "js",
    "--root",
    root,
    "--state",
    join(root, "state"),
    "--mode",
    "serve-fixture",
    ...["@rust", "@python", "@ipp", "@typescript", "@aos/voice"].flatMap(
      (n) => ["--exclude-package", n],
    ),
  ];
  try {
    for (const available of [true, false]) {
      const runtime = await host(
        args,
        available
          ? undefined
          : { ...process.env, PATH: "/aos-missing-backend" },
      );
      let client;
      try {
        client = await connect(runtime.endpoint);
        for (const profile of profiles) {
          const open = () =>
            client.call("/js/os/process", "process.open", {
              profile,
              args:
                profile === "claude-stream"
                  ? argumentsFor(
                      "Sandbox test",
                      new Set(["mcp__aos__aos_update_work"]),
                    )
                  : profile === "claude"
                    ? ["auth", "status"]
                    : [],
            });
          if (!available) {
            await assert.rejects(open, /Executable not found: bwrap/, profile);
            continue;
          }
          const { address } = await open();
          try {
            const { state } = await client.call(address, "get-state");
            assert.equal(state.isolation.enforced, true, profile);
            assert.equal(state.isolation.backend, "bubblewrap", profile);
          } finally {
            await client.call(address, "process.close");
          }
        }
      } finally {
        client?.close();
        await runtime.close();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
