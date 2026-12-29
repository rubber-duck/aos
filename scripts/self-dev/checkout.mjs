import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export function checkout(root) {
  // A frozen source directory may have no Git information. Never walk
  // upwards to a parent repository or execute a checkout's fsmonitor.
  const unknown = { revision: null, modified: null };
  if (!existsSync(join(root, ".git"))) return unknown;
  const git = (...args) =>
    execFileSync(
      "/usr/bin/git",
      [
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 10000,
        env: {
          PATH: "/usr/bin:/bin",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).trim();

  try {
    const revision = git("rev-parse", "--verify", "HEAD");
    // A configured clean/process filter can run a program on status.
    // Unknown is preferable to executing project commands to inspect it.
    if (
      /^filter\..*\.(?:clean|process)$/m.test(
        git("config", "--name-only", "--list"),
      )
    )
      return { revision, modified: null };
    return {
      revision,
      modified: Boolean(
        git("status", "--porcelain", "--ignore-submodules=all"),
      ),
    };
  } catch {
    return unknown;
  }
}
