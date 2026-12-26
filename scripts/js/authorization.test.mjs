import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

test("real V8 actor tracks accepted authority, cancellation and scoped policy", {
  timeout: 120000,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "aos-auth-"));
  try {
    const root = join(temp, "files");
    await mkdir(root);
    await writeFile(join(root, "fixture.txt"), "authorization fixture\n");
    const { stdout } = await promisify(execFile)(
      "target/debug/aos-native",
      [
        "js",
        "--root",
        root,
        "--state",
        join(temp, "state"),
        "--mode",
        "authorization",
      ],
      { timeout: 110000, maxBuffer: 4 * 1024 * 1024 },
    );
    const { result } = JSON.parse(
      stdout.split("\n").find((line) => line.includes('"event":"result"')),
    );
    assert.deepEqual(result.sdk, {
      callerRead: true,
      callerWrite: false,
      selfRead: false,
      denied: ["admin", "spawn", "restart", "stream"],
    });
    for (const field of [
      "scopes",
      "threeHostDelegation",
      "liveRevisions",
      "revocation",
      "queuedRevocation",
      "acceptedContext",
      "runningCancellation",
      "completionTracking",
      "independentObservation",
      "streamTickets",
    ])
      assert.equal(result[field], true, field);
    assert.equal(result.streamBytes, 22);
    assert.deepEqual(result.remote, {
      twoProcesses: true,
      bytes: 22,
      revocation: true,
      adminDenied: true,
      queuedCancelled: true,
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
