import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";

export function requireLF(path, text) {
  if (text.includes("\r"))
    throw Error(`${path}: source requires LF line endings`);
}

// Check the immutable tree before accepting an imported source revision.
// A checkout can hide CRLF in a blob. Keep binary detection in Git, disable
// text conversion and never materialize or execute the imported project.
export async function verifyGitSource(root, revision = "HEAD") {
  const git = ["--no-replace-objects", "-C", root];
  const tree = execFileSync(
    "git",
    [...git, "rev-parse", "--verify", "--end-of-options", `${revision}^{tree}`],
    {
      encoding: "utf8",
    },
  ).trim();
  const child = spawn(
    "git",
    [...git, "grep", "-Ilz", "--no-textconv", "-F", "-e", "\r", tree, "--"],
    {
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  let first = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    if (!first.includes("\0")) first += chunk;
  });
  const [status] = await once(child, "close");
  if (status === 1) return tree;
  if (status !== 0) throw Error(`Could not verify Git source for ${root}`);
  const path = first.split("\0", 1)[0].slice(tree.length + 1);
  throw Error(
    `${root}: Git source ${JSON.stringify(path)} requires LF line endings`,
  );
}

export async function verifyCheckout(root) {
  // Studio also accepts frozen directories and local fixtures without Git.
  if (existsSync(join(root, ".git"))) await verifyGitSource(root);
}
