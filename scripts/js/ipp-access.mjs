import assert from "node:assert/strict";
import { compileUI } from "../../apps/ipp/compile.mjs";

export async function accessShield(page, count) {
  const title = count ? `Access control (${count})` : "Access control";
  await page.waitForFunction(
    (tip) =>
      window.frame.scene.controls.some(
        (c) => c.action === "status:access" && c.tip === tip,
      ),
    title,
  );
  const { x, y, width, height } = await page.evaluate(() =>
    window.frame.scene.controls.find((c) => c.action === "status:access"),
  );
  assert.equal(width, 44);
  assert.equal(height, 44);
  return { x: x + width / 2, y: y + height / 2 };
}

export async function verifyAccess({ page, call, worker, failures }) {
  const assistant = "/apps/assistant";
  const probe = "/apps/reporter";
  const notifications = "/apps/notifications";
  const build = JSON.parse(
    await compileUI("browser", "scripts/js/ipp-access-fixture"),
  );
  // Reuse the launcher's self-service and delegation message permissions.
  const spawn = (address = probe) =>
    worker().evaluate(
      async ([assistant, probe, build]) => {
        const host = globalThis.testHost;
        const entry = host.entries.get(assistant);
        const { access } = entry.options;
        const { bindings, roles } = await host.call(
          "/local/_auth",
          "auth.catalog",
          { subject: entry.actor.id },
        );
        const grants = bindings
          .filter((b) =>
            roles.some(
              (r) =>
                r.id === b.role &&
                ["request-access", "delegate-access"].includes(r.name),
            ),
          )
          .map(({ role, roleRevision, scope }) => ({
            role,
            expectedRevision: roleRevision,
            scope,
          }));
        if (grants.length !== 2)
          throw Error("Missing self-service or delegation API");
        const actor = await host.spawn(probe, build, { access }, { grants });
        return actor.actor;
      },
      [assistant, address, build],
    );
  const actor = await spawn();
  const sibling = await spawn("/apps/second-reporter");
  const attempt = (type, data = {}, destination) =>
    call(probe, "probe.call", { type, data, destination });
  const denied = async () =>
    assert.match((await notify()).error, /PermissionDenied/);
  const notify = () =>
    attempt("notifications.post", { text: "Report ready" }, notifications);
  const name = "progress-reporter";
  const details = {
    role: name,
    purpose: "Show an update when processing finishes.",
    reason:
      "You can leave the <strong>report</strong> window while I process your files.",
  };
  const request = () => attempt("access.request", details);
  const status = async (id) => (await attempt("access.status", { id })).status;
  const dialog = page.getByRole("dialog", { name: "Access control" });
  const press = (name) =>
    dialog.getByRole("button", { name, exact: true }).click();
  const review = async () => {
    const { x, y } = await accessShield(page, 1);
    await page.mouse.click(x, y);
  };
  const choose = (field, label) =>
    dialog.getByLabel(field, { exact: true }).selectOption({ label });
  const wait = (text) =>
    dialog.getByText(text, { exact: true }).filter({ visible: true }).waitFor();
  const queue = dialog.getByRole("complementary", { name: "Access requests" });
  const history = queue.getByRole("tab", { name: /^History/ });
  const pending = queue.getByRole("tab", { name: /^Pending/ });
  const selected = queue.locator('[aria-current="true"]');
  const reviewPane = dialog.getByRole("article");

  await denied();
  await page.keyboard.press("a");
  await wait("No pending requests");
  await press("Roles");
  await dialog.getByLabel("Role name").fill(name);
  await dialog
    .getByLabel("Description (optional)")
    .fill("Report completion in the room.");
  await choose("Target actor", notifications);
  await dialog.getByText("notifications.post").click();
  await press("Create role");
  await wait("Role created. Choose Assignments to grant it.");
  await page.keyboard.press("Escape");
  const { roles } = await attempt("access.roles");
  assert.deepEqual(
    roles.find((r) => r.name === name),
    {
      name,
      revision: 1,
      target: notifications,
      actions: ["notifications.post"],
    },
  );
  assert.ok(!roles.some((r) => r.name === "administrator"));
  await denied();
  assert.match(
    (await attempt("access.request", { ...details, subject: assistant })).error,
    /Expected/,
  );
  assert.match(
    (await attempt("access.request", { ...details, reason: " " })).error,
    /reason/,
  );
  assert.match(
    (await attempt("access.request", { ...details, role: "administrator" }))
      .error,
    /unavailable/,
  );
  assert.ok((await attempt("access.approve")).error);
  assert.ok((await attempt("auth.roles.assign", {}, "/local/_auth")).error);

  const emptyShield = await accessShield(page, 0);
  const first = await request();
  assert.deepEqual(await accessShield(page, 1), emptyShield);
  assert.equal(first.status, "pending");
  assert.match((await request()).error, /already pending/);
  await assert.rejects(
    worker().evaluate(
      ([assistant, id]) => {
        const host = globalThis.testHost;
        return host.rpc(
          host.entries.get(assistant),
          "/local/access",
          "access.status",
          { id },
        );
      },
      [assistant, first.id],
    ),
    /Unknown request/,
  );
  // The key opening Access must not also approve, even when held down.
  await page.keyboard.down("a");
  await wait(details.purpose);
  await page.keyboard.down("a");
  await page.keyboard.up("a");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Shift+d");
  assert.equal(await status(first.id), "pending");
  for (const text of [
    actor.id,
    details.purpose,
    details.reason,
    "notifications.post",
    "Report completion in the room.",
  ])
    await wait(text);
  for (const value of [probe, notifications, name]) {
    assert.ok((await reviewPane.textContent()).includes(value));
  }
  for (const label of ["Approve", "Deny"]) {
    const command = dialog.getByRole("button", { name: label, exact: true });
    assert.equal(await command.getAttribute("aria-keyshortcuts"), label[0]);
    assert.equal(await command.locator("u").textContent(), label[0]);
  }
  await dialog.getByText(/Post messages visible/).waitFor();
  assert.equal(await dialog.locator(".statement strong").count(), 0);
  // No decision via scripted clicks or messages from untrusted windows.
  await dialog.getByRole("button", { name: "Approve" }).evaluate((b, id) => {
    window.postMessage({ op: "approve", id }, "*");
    b.click();
    b.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
  }, first.id);
  assert.equal(await status(first.id), "pending");

  await press("Deny");
  await wait("Request denied.");
  assert.equal(await status(first.id), "denied");
  await denied();

  await history.click();
  const second = await request();
  const waiting = queue
    .getByRole("tabpanel", { name: /^Pending/ })
    .getByRole("button");
  await queue.getByRole("tab", { name: "Pending 1" }).waitFor();
  assert.equal(await waiting.count(), 0);
  await selected.getByText("Denied").waitFor();
  assert.equal(await selected.getAttribute("data-id"), first.id);
  assert.equal(
    await dialog.getByRole("button", { name: "Approve" }).count(),
    0,
  );
  await page.keyboard.press("a");
  assert.equal(await status(second.id), "pending");
  await pending.click();
  await waiting.waitFor();

  // A different actor's arrival cannot change the active decision.
  const other = await call(sibling.address, "probe.call", {
    type: "access.request",
    data: { ...details, reason: "Report on the second file." },
  });
  await waiting.nth(1).waitFor();
  assert.deepEqual(await accessShield(page, 2), emptyShield);
  async function checkRequestRow() {
    assert.doesNotMatch(await selected.textContent(), /Pending/);
    const requester = await selected.locator("strong").boundingBox();
    const stamp = await selected.locator("time").boundingBox();
    const permission = await selected.locator(".permission-list").boundingBox();
    assert.ok(stamp.x >= requester.x + requester.width);
    assert.ok(stamp.y + stamp.height <= permission.y);
    assert.ok(stamp.y < requester.y + requester.height);
  }
  await checkRequestRow();
  assert.equal(await selected.locator("strong").textContent(), probe);
  assert.equal(
    await selected.locator(".permission-list").textContent(),
    "Post notifications",
  );
  assert.equal(await selected.getAttribute("data-id"), second.id);
  await page.keyboard.press("ArrowDown");
  await wait("Report on the second file.");
  assert.equal(await selected.getAttribute("data-id"), other.id);
  await page.keyboard.press("ArrowRight");
  assert.equal(await history.getAttribute("aria-selected"), "true");
  assert.equal(await selected.getAttribute("data-id"), first.id);
  await page.keyboard.press("ArrowLeft");
  assert.equal(await selected.getAttribute("data-id"), other.id);
  await page.keyboard.press("d");
  await wait("Request denied.");
  assert.equal(await selected.count(), 0);
  await page.keyboard.press("d");
  assert.equal(await status(second.id), "pending");
  assert.equal(
    (
      await call(sibling.address, "probe.call", {
        type: "access.status",
        data: { id: other.id },
      })
    ).status,
    "denied",
  );
  await page.keyboard.press("ArrowUp");
  await wait(details.purpose);
  await page.setViewportSize({ width: 375, height: 720 });
  await checkRequestRow();
  for (const region of [dialog, queue, reviewPane]) {
    assert.ok(await region.evaluate((d) => d.scrollWidth === d.clientWidth));
  }
  const allow = dialog.getByRole("checkbox", { name: "Allow delegation" });
  assert.equal(await allow.isChecked(), false);
  await allow.check();
  await page.keyboard.press("Tab");
  await page.keyboard.press("a");
  await wait("Request approved.");
  await accessShield(page, 0);
  assert.equal(await status(second.id), "approved");
  assert.equal((await notify()).count, 1);
  const approved = await attempt("access.status", { id: second.id });
  assert.equal(approved.grant.issuer.address, "/local/_auth");
  const derived = await attempt("delegate", { to: sibling }, notifications);
  assert.equal(derived.parent, approved.grant.id);
  const siblingNotify = () =>
    call(sibling.address, "probe.call", {
      type: "notifications.post",
      destination: notifications,
      data: { text: "Checked" },
    });
  assert.equal((await siblingNotify()).count, 2);
  assert.deepEqual(
    (await call(notifications, "get-state")).state.items.map(
      (item) => item.source,
    ),
    [sibling.address, probe],
  );

  await press("Assignments");
  await choose("Actor", sibling.address);
  await dialog
    .locator("summary")
    .filter({ hasText: name + " · delegated" })
    .click();
  await dialog.getByText("from " + approved.grant.id + ".").waitFor();
  await choose("Actor", probe);
  await choose("Role", name);
  const revoke = async () => {
    await dialog.locator("summary").filter({ hasText: name }).click();
    await press("Revoke role");
    await wait("Assignment revoked.");
    await denied();
  };
  const read = () =>
    call("/local/_auth", "auth.access.read", { host: "/local" });
  const grants = await read();
  const record = grants.issued.find((g) => g.request === second.id);
  assert.equal(record.authority, grants.approvalGrant);
  assert.equal(record.approver.address, "/local/access");
  assert.ok(!approved.approval);
  assert.ok(
    (await attempt("auth.access.read", { host: "/local" }, "/local/_auth"))
      .error,
  );
  assert.ok(
    (
      await attempt(
        "auth.access.change",
        { host: "/local", args: { op: "revoke-issued", issued: record.id } },
        "/local/_auth",
      )
    ).error,
  );
  await press("Approvals");
  await press("Revoke approval branch");
  await wait("Approval authority revoked. Existing grants remain in place.");
  assert.equal((await read()).approvalGrant, null);
  assert.equal(await status(second.id), "approved");
  assert.equal((await siblingNotify()).count, 3);
  await dialog
    .getByLabel("Approval grant or branch")
    .selectOption(grants.approvalRoot);
  await dialog.locator("summary").filter({ hasText: name }).click();
  await dialog
    .getByText("Grant " + record.id, { exact: false })
    .first()
    .waitFor();
  await dialog.getByText(/second-reporter · delegated/).waitFor();
  assert.ok(await dialog.evaluate((d) => d.scrollWidth === d.clientWidth));
  await press("Withdraw grant");
  await wait("Issued grant withdrawn.");
  await denied();
  assert.equal(await status(second.id), "revoked");
  assert.match((await siblingNotify()).error, /PermissionDenied/);
  await press("Enable approvals");
  await wait("New approval authority granted.");
  assert.notEqual((await read()).approvalGrant, grants.approvalGrant);
  await press("Assignments");
  await choose("Actor", probe);
  await choose("Role", name);
  await press("Assign role");
  await wait("Role assigned.");
  // The notification stack keeps the last three entries.
  assert.equal((await notify()).count, 3);
  assert.equal(
    (await call(notifications, "get-state")).state.items[0].source,
    probe,
  );
  assert.match(
    (await attempt("delegate", { to: sibling }, notifications)).error,
    /No eligible grant/,
  );
  await revoke();
  await page.keyboard.press("Escape");

  // Same code and actor type, distinct live target identities.
  await page.keyboard.press("a");
  await press("Roles");
  await dialog.getByLabel("Role name").fill("reporter-health");
  await choose("Target actor", probe);
  await dialog.getByText("health", { exact: true }).click();
  await press("Create role");
  await wait("Role created. Choose Assignments to grant it.");
  await press("Assignments");
  await choose("Actor", assistant);
  await choose("Role", "reporter-health");
  await press("Assign role");
  await wait("Role assigned.");
  const health = (target) =>
    worker().evaluate(
      ([assistant, target]) => {
        const host = globalThis.testHost;
        return host.rpc(host.entries.get(assistant), target, "health");
      },
      [assistant, target],
    );
  assert.equal((await health(probe)).status, "ok");
  await assert.rejects(health(sibling.address), /PermissionDenied/);
  await page.keyboard.press("Escape");

  // The pending catalog follows the default, the existing grant retains its
  // reviewed permissions and the operator can still inspect and withdraw it.
  const before = await read();
  const reporter = before.roles.find((r) => r.name === "reporter-health");
  const original = before.assignments.find((b) => b.role === reporter.id);
  assert.equal(original.roleRevision, 1);
  const resource = before.targets.find(
    (t) => t.id === reporter.target,
  ).resource;
  await call("/local/_auth", "auth.roles.publish", {
    name: reporter.name,
    expectedRevision: 1,
    permissions: [{ resourceType: resource.resourceType, action: "get-state" }],
  });
  await call("/local/_auth", "auth.roles.activate", {
    role: reporter.id,
    revision: 2,
    expectedActiveRevision: 1,
  });
  const after = await read();
  assert.equal(after.roles.find((r) => r.id === reporter.id).revision, 2);
  const pinned = after.assignments.find((b) => b.id === original.id);
  assert.equal(pinned.pinned.revision, 1);
  assert.deepEqual(pinned.pinned.actions, ["health"]);
  assert.deepEqual(pinned.effectiveActions, ["health"]);
  await assert.rejects(
    call("/local/_auth", "auth.roles.revoke", {
      binding: original.id,
      externallyManaged: true,
    }),
    /Access Control/,
  );
  const impact = await call("/local/_auth", "auth.roles.preview-invalidation", {
    role: reporter.id,
    revision: 1,
  });
  assert.ok(
    impact.affected.some((b) => b.id === original.id && b.externallyManaged),
  );
  await assert.rejects(
    call("/local/_auth", "auth.roles.invalidate", {
      role: reporter.id,
      revision: 1,
      expectedPolicyVersion: impact.policyVersion,
    }),
    /managed grant/,
  );
  assert.equal((await health(probe)).status, "ok");

  // A new active revision must not ride an old request.
  const outdated = await request();
  await review();
  await wait(actor.id);
  const target = await call("/local/_registry", "registry.describe", {
    address: notifications,
  });
  const role = await call("/local/_auth", "auth.roles.publish", {
    name,
    expectedRevision: 1,
    permissions: [
      {
        action: "health",
        resourceType: target.authorization.resource.resourceType,
      },
    ],
  });
  await call("/local/_auth", "auth.roles.activate", {
    role: role.id,
    revision: 2,
    expectedActiveRevision: 1,
  });
  // Activating the new revision must invalidate the pending role without another action.
  await accessShield(page, 0);
  await page.keyboard.press("a");
  await wait("No pending requests");
  await history.click();
  await selected.getByText("Expired").waitFor();
  assert.equal(await status(outdated.id), "expired");
  // Old decisions show the original permission, even after the active role
  // changed from notifications.post to health.
  await queue.getByRole("button").filter({ hasText: "Revoked" }).click();
  await wait("notifications.post");
  await reviewPane.getByText(/Post messages visible/).waitFor();
  assert.equal(await reviewPane.getByRole("button").count(), 0);
  assert.match(
    (await attempt("health", {}, notifications)).error,
    /PermissionDenied/,
  );
  await page.keyboard.press("Escape");

  const stale = await request();
  await review();
  await wait(actor.id);
  await worker().evaluate(async (address) => {
    const host = globalThis.testHost;
    await host.stop(host.entries.get(address));
  }, probe);
  const replacement = await spawn();
  assert.notEqual(actor.id, replacement.id);
  // Retiring a requester clears the tray without needing a decision.
  await accessShield(page, 0);
  await wait("No pending requests");
  await history.click();
  await selected.getByText("Expired").waitFor();
  await page.keyboard.press("a");
  await denied();
  await assert.rejects(health(probe), /PermissionDenied/);
  assert.match(
    (await attempt("health", {}, notifications)).error,
    /PermissionDenied/,
  );
  assert.match(
    (await attempt("access.status", { id: stale.id })).error,
    /Unknown request/,
  );
  assert.deepEqual(failures, []);
}
