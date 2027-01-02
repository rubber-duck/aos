import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import {
  appendFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import inputs from "../../crates/aos-native/src/dev_inputs.json" with {
  type: "json",
};
import { authority } from "../self-dev/authority.mjs";
import { checkConfig } from "../self-dev/config.mjs";
import { launcher } from "../self-dev/launcher.mjs";
import {
  build,
  configuration,
  identity,
  reproduce,
  verify,
} from "../self-dev/release.mjs";
import { connect, host } from "./semantic-transport.mjs";

async function copy(source, dest) {
  await cp(source, dest, {
    recursive: true,
    preserveTimestamps: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
  });
}

// Never mutate the operator's IPP checkout. Include the same source inputs the
// native profile expects, with a private copy of the TypeScript client.
async function fixture(dir) {
  const ipp = resolve(process.env.IPP_ROOT ?? "../ipp");
  for (const entry of [...inputs.ipp, ...inputs.fonts])
    await copy(join(ipp, entry), join(dir, entry));
}

// The operator supplies a source replacement to a scoped AOS filesystem.
// Its build script checks the process boundary, and only the new executable
// understands the probe command. Never write into a real checkout.
async function changeHost(workspace) {
  for (const entry of [...inputs.aos, inputs.v8])
    await copy(entry, join(workspace, entry));
  const root = join(workspace, "crates/aos-native");
  await writeFile(
    join(root, "build.rs"),
    `fn main() {
    assert!(std::fs::write("sandbox-write-test", b"").is_err());
    assert_eq!(std::env::var("HOME").unwrap(), "/home/actor");
    assert!(std::env::var("SOURCE_DATE_EPOCH").unwrap().parse::<u64>().is_ok());
    println!("cargo:rustc-env=RELEASE_PROBE=rebuilt");
}`,
  );
  const source = await readFile(join(root, "src/main.rs"), "utf8");
  const marker = 'Some("dev-build") =>';
  assert.ok(source.includes(marker));
  await writeFile(
    join(root, "replacement.rs"),
    source.replace(
      marker,
      'Some("release-probe") => { println!("{}", env!("RELEASE_PROBE")); Ok(()) },\n        ' +
        marker,
    ),
  );
  const runtime = await host(["source", "--root", root, "--writable"]);
  try {
    const client = await connect(runtime.endpoint);
    try {
      await client.call("/source/filesystem", "copy", {
        entry: "replacement.rs",
        destination: "src/main.rs",
        overwrite: true,
      });
    } finally {
      client.close();
    }
  } finally {
    await runtime.close();
  }
}

test("AOS rebuilds its successor, reconstructs the screen with a changed IPP SDK and recovers", {
  timeout: 3600000,
}, async (t) => {
  await mkdir("work", { recursive: true });
  const home = await mkdtemp(resolve("work/self-test-"));
  const ippRoot = join(home, "ipp");
  let recovered = Promise.withResolvers();
  const report = (event) => {
    if (event.event === "recovered") recovered.resolve(event);
    if (event.event === "recovery-failed") recovered.reject(Error(event.error));
  };
  const policy = await authority();
  const { operator } = policy;
  const dev = launcher(home, { report, operator });
  t.after(async () => {
    await dev.close();
    await policy.close();
    await rm(home, { recursive: true, force: true });
  });

  await fixture(ippRoot);
  const initial = await build(home, null, { ippRoot, signal: t.signal });
  const first = await dev.activate(initial);
  const old = await configuration(home, first.active);
  assert.equal(old.config.ippRoot, ippRoot);
  assert.equal(old.config.workspace, resolve("."));
  assert.equal(old.revisions.ipp, null);
  assert.match(old.inputs, /^[a-f0-9]{64}$/);
  assert.deepEqual((await configuration(home, null)).config, old.config);
  assert.throws(
    () =>
      checkConfig({
        ...old.config,
        tools: { ...old.config.tools, rustc: "other" },
      }),
    /rustc version changed/,
  );
  assert.throws(
    () => checkConfig({ ...old.config, renderer: "other" }),
    /Unsupported/,
  );
  assert.equal(first.selected, 0);
  assert.ok(first.frame.drawCalls > 0);
  assert.equal((await dev.press(2)).selected, 2);

  // The installed AOS executable and its pinned TS builder now handle both
  // a rejected generation and the successful retry while the old UI is live.
  const source = join(ippRoot, "packages/ipp-client/src/profiling.ts");
  const original = await readFile(source, "utf8");
  await appendFile(
    source,
    "\nconst bad: number = 'deliberate build failure';\n",
  );
  await assert.rejects(
    build(home, first.active, { signal: t.signal }),
    /AOS build failed/,
  );
  assert.deepEqual(await configuration(home, first.active), old);
  assert.equal(dev.status().pid, first.pid);
  assert.equal((await dev.press(1)).selected, 1);
  await writeFile(source, `${original}\nexport const generationTest = 2;\n`);
  const workspace = join(home, "aos");
  await changeHost(workspace);
  const next = await build(home, first.active, {
    refresh: true,
    ippRoot,
    workspace,
    signal: t.signal,
  });
  assert.equal(dev.status().active, first.active);
  const second = await dev.activate(next);
  assert.notEqual(first.pid, second.pid);
  assert.notEqual(first.pin, second.pin);
  assert.notEqual(first.screen, second.screen);
  assert.equal(second.frame.selected, 1);
  assert.equal(second.previous, first.active);

  const current = await configuration(home, second.active);
  assert.equal(current.config.workspace, workspace);
  assert.notEqual(current.inputs, old.inputs);
  const installed = join(home, "releases", next);
  assert.equal(
    execFileSync(join(installed, "aos-native"), ["release-probe"], {
      encoding: "utf8",
      timeout: 10000,
    }).trim(),
    "rebuilt",
  );
  const broken = join(home, "broken");
  await copy(installed, broken);
  // A candidate with the expected graph but a broken native renderer must
  // never replace the working process or become the fallback.
  await writeFile(join(broken, "gles_host"), "#!/bin/sh\nexit 9\n");
  const id = await identity(broken);
  await rename(broken, join(home, "releases", id));
  await assert.rejects(dev.activate(id), /Exited before frame/);
  assert.equal(dev.status().pid, second.pid);
  assert.equal((await dev.press(2)).selected, 2);
  await appendFile(join(home, "releases", id, "screen.json"), " ");
  await assert.rejects(dev.activate(id), /contents changed/);

  // Kill each real child independently. Wait for the launcher's completed
  // recovery event before touching the replacement process.
  for (const name of ["gles_host", "aos-native"]) {
    if (dev.status().active !== next) await dev.activate(next);
    const pid = dev.status().pid;
    const children = await readFile(
      `/proc/${pid}/task/${pid}/children`,
      "utf8",
    );
    const targets = [];
    for (const child of children.trim().split(/\s+/)) {
      if ((await readFile(`/proc/${child}/comm`, "utf8")).trim() === name)
        targets.push(Number(child));
    }
    assert.equal(targets.length, 1);
    process.kill(targets[0], "SIGKILL");
    const timer = setTimeout(
      () => recovered.reject(Error("Recovery deadline expired")),
      45000,
    );
    const restored = await recovered.promise.finally(() => clearTimeout(timer));
    assert.equal(restored.active, first.active);
    assert.equal(restored.previous, null);
    assert.equal(restored.pin, first.pin);
    assert.deepEqual(await configuration(home, restored.active), old);
    assert.equal(restored.frame.selected, 2);
    recovered = Promise.withResolvers();
  }
  assert.equal((await dev.press(1)).selected, 1);
  await dev.close();

  const restarted = launcher(home, { operator });
  try {
    const current = await restarted.resume();
    assert.equal(current.frame.selected, 1);
    assert.equal(current.active, first.active);
  } finally {
    await restarted.close();
  }

  // The original checkouts and shell settings can disappear. Rebuild the
  // second release with its original builder, even with the first selected.
  await rename(workspace, workspace + "-away");
  await rename(ippRoot, ippRoot + "-away");
  const pointer = await readFile(join(home, "active.json"), "utf8");
  const result = await reproduce(home, next, { signal: t.signal });
  t.diagnostic("Reproduction " + JSON.stringify(result));
  assert.equal(result.reproducedFrom, next);
  assert.equal(result.identical, true);
  assert.equal(result.candidate, next);
  const rebuilt = await verify(home, result.candidate);
  assert.equal(rebuilt.pin, second.pin);
  assert.equal(rebuilt.screen, second.screen);
  assert.equal(
    execFileSync(join(rebuilt.dir, "aos-native"), ["release-probe"], {
      encoding: "utf8",
      timeout: 10000,
    }).trim(),
    "rebuilt",
  );
  assert.equal(await readFile(join(home, "active.json"), "utf8"), pointer);
  await appendFile(
    join(home, "inputs", current.inputs, "host/builder.json"),
    " ",
  );
  await assert.rejects(reproduce(home, next), /Stored build inputs changed/);
});
