import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "@playwright/test";
import { studio } from "../self-dev/browser.mjs";

const grant = (role, target = "installation") => ({
  role,
  target,
  revision: 1,
});

function client(url) {
  const { origin, hash } = new URL(url);
  const headers = {
    Authorization: "Bearer " + new URLSearchParams(hash.slice(1)).get("code"),
  };
  return {
    async call(op, params = {}, expected = 200) {
      const response = await fetch(origin + "/call", {
        method: "POST",
        headers: {
          ...headers,
          Origin: origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ op, params, subject: "operator" }),
      });
      const { error, value } = await response.json();
      assert.equal(response.status, expected, op + " " + (error ?? ""));
      return value;
    },
    async snapshot() {
      const response = await fetch(origin + "/events", { headers });
      assert.equal(response.status, 200);
      const reader = response.body
        .pipeThrough(new TextDecoderStream())
        .getReader();
      let line = "";
      while (!line.includes("\n")) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        line += chunk.value;
      }
      await reader.cancel();
      return JSON.parse(line.split("\n")[0]);
    },
  };
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "studio-policy-"));
  const home = join(root, "store");
  const workspace = join(root, "aos");
  const ippRoot = join(root, "ipp");
  for (const [dir, name] of [
    [workspace, "AOS"],
    [ippRoot, "IPP"],
  ]) {
    await mkdir(join(dir, "docs"), { recursive: true });
    await writeFile(
      join(dir, "docs/architecture.md"),
      "# " + name + " architecture\n",
    );
    await mkdir(join(dir, "packages/widget/src"), { recursive: true });
    await writeFile(
      join(dir, "packages/widget/src/value.ts"),
      "export function value(): number { return 12; }\n",
    );
    await writeFile(
      join(dir, "tsconfig.json"),
      '{"compilerOptions":{"strict":true}}',
    );
  }
  const instance = await studio({
    home,
    workspace,
    ippRoot,
    port: randomInt(16000, 32000),
  });
  t.after(async () => {
    await instance.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    operator: client(instance.url),
    url: instance.url,
    workspace,
    ippRoot,
  };
}

test("Studio pins project grants, checks live authority and binds edits to their issuer", async (t) => {
  const { operator, workspace, ippRoot } = await setup(t);
  const issue = async (...grants) =>
    operator.call("access.issue", { label: "test", grants });
  for (const item of [
    grant("manage"),
    grant("read", "*"),
    { ...grant("read", "ipp"), revision: 2 },
    grant("deploy", "*"),
  ])
    await operator.call("access.issue", { label: "bad", grants: [item] }, 400);
  await operator.call(
    "access.issue",
    { label: "no read", grants: [grant("edit", "aos")] },
    403,
  );
  assert.deepEqual((await operator.snapshot()).access.links, []);
  const read = grant("read", "aos"),
    edit = grant("edit", "aos");
  const viewer = client((await issue(read)).url);
  const link = await issue(read, edit);
  const editor = client(link.url);
  const peer = client((await issue(read, edit)).url);
  const path = "packages/widget/src/value.ts";
  const point = { project: "aos", path, line: 1, column: 17 };
  const source = (await viewer.call("read", point)).source;
  assert.match(source, /return 12/);
  const status = await viewer.snapshot();
  assert.deepEqual(status.config, {});
  assert.deepEqual(status.log, []);
  assert.equal(status.live, undefined);
  assert.equal(status.access.links, undefined);
  assert.equal(status.access.manage, false);
  for (const op of [
    "list",
    "read",
    "outline",
    "definition",
    "references",
    "diagnostics",
    "inspect",
    "preview",
    "apply",
  ])
    await editor.call(
      op,
      { ...point, project: "ipp", subject: "operator" },
      403,
    );
  for (const op of [
    "preview",
    "apply",
    "access.issue",
    "access.revoke",
    "build",
    "reproduce",
    "resume",
    "activate",
    "restart",
    "rollback",
    "cancel",
    "present",
  ])
    await viewer.call(
      op,
      { ...point, id: link.id, role: "administrator" },
      403,
    );
  const inspection = await editor.call("inspect", point);
  assert.ok(inspection.selection);
  const params = {
    project: "aos",
    selection: inspection.selection,
    code: inspection.source.replace("12", "34"),
  };
  await peer.call("preview", params, 400);
  const { edit: ticket } = await editor.call("preview", params);
  assert.ok(ticket);
  await peer.call("apply", { project: "aos", edit: ticket }, 400);
  await editor.call("apply", { project: "aos", edit: ticket });
  assert.match(await readFile(join(workspace, path), "utf8"), /return 34/);
  assert.match(await readFile(join(ippRoot, path), "utf8"), /return 12/);
  await operator.call("access.revoke", { id: link.id });
  await editor.call("read", point, 401);
  await editor.call("apply", { project: "aos", edit: ticket }, 401);
  await peer.call("read", point);
  const builder = client((await issue(grant("build"))).url);
  assert.equal((await builder.snapshot()).access.build, true);
  for (const op of ["read", "apply", "restart", "rollback", "access.issue"])
    await builder.call(op, point, 403);
});

test("An operator issues and revokes a read-only IPP link while its browser stays open", async (t) => {
  const { url } = await setup(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const admin = await browser.newPage();
  const viewer = await browser.newPage({
    viewport: { width: 390, height: 844 },
  });
  const failures = [];
  for (const page of [admin, viewer])
    page.on("pageerror", (error) => failures.push(error.message));
  await admin.goto(url);
  await admin.click("#show-releases");
  await admin.click("#manage-access");
  await admin.fill("#link-name", "IPP reviewer");
  await admin.selectOption("#grant-ipp", "read");
  await admin.click("#create-link");
  await admin.locator("#link-url").waitFor();
  const link = await admin.inputValue("#link-url");
  await viewer.goto(link);
  await viewer
    .locator("#content h1")
    .filter({ hasText: "IPP architecture" })
    .waitFor();
  assert.equal(await viewer.isDisabled("#project-aos"), true);
  assert.equal(await viewer.isDisabled("#build"), true);
  assert.equal(await viewer.isVisible("#edit-symbol"), false);
  await viewer.click("#show-releases");
  assert.equal(await viewer.isVisible("#manage-access"), false);
  assert.equal(await viewer.isVisible("#restart"), false);
  await admin.click(".link-row button");
  await admin.click("#confirm-yes");
  await viewer.locator("#sign-in[open]").waitFor();
  assert.equal(await viewer.isVisible("main"), false);
  assert.equal(
    await viewer.evaluate(() => sessionStorage.getItem("aos.studio")),
    null,
  );
  await client(link).call(
    "read",
    { project: "ipp", path: "docs/architecture.md" },
    401,
  );
  assert.deepEqual(failures, []);
});
