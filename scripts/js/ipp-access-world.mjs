import assert from "node:assert/strict";
import { accessProbes, accessShield, operatorChange } from "./ipp-access.mjs";

const notifications = "/apps/notifications";
const probe = "/apps/reporter";
const earlier = "/apps/importer";

/** Let the test see what no connection can: the state of the panel. */
export async function exposeAccessWorld(page) {
  await page.addInitScript(() => {
    globalThis.asked = [];
    const { postMessage } = Worker.prototype;
    Worker.prototype.postMessage = function (message, ...rest) {
      if (message?.op === "call") globalThis.asked.push(message.name);
      return postMessage.call(this, message, ...rest);
    };
  });
  await page.route("**/access-world.mjs", async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    const marker = "      input = renderer.attachTrustedInput(";
    assert.ok(body.includes(marker));
    await route.fulfill({
      response,
      body: body.replace(
        marker,
        `globalThis.secure = { host, desk, world: reference, statuses: [] };
        trusted.onState(({ status }) => secure.statuses.push(status));
        const { seen } = desk;
        desk.seen = (question) => seen((secure.seen = question));
        const { render } = panel;
        panel.render = async (page, size) => {
          await render(page, size);
          secure.drawn = page;
        };
        ${marker}`,
      ),
    });
  });
}

/** Two actors ask for the same access, and the user reviews the second one. */
async function reviewSecond({ page, call, worker }) {
  const spawn = await accessProbes(worker);
  await spawn();
  await spawn(earlier);
  const attempt = (type, data = {}, destination) =>
    call(probe, "probe.call", { type, data, destination });
  const { targets } = await call("/local/_auth", "auth.access.read", {
    host: "/local",
  });
  await operatorChange({ worker }, "/local", {
    op: "create",
    name: "progress-reporter",
    note: "Report completion in the room.",
    target: targets.find(({ address }) => address === notifications).id,
    actions: ["notifications.post"],
  });
  const data = {
    role: "progress-reporter",
    purpose: "Show an update when processing finishes.",
    reason: "You can leave the window while I process your files.",
  };
  const request = () => attempt("access.request", data);
  await call(earlier, "probe.call", { type: "access.request", data });
  await accessShield(page, 1);
  const { id } = await request();
  await accessShield(page, 2);
  // Both cards are open. The longest wait is on top, so take the other.
  const review = await page.waitForFunction(
    (stage) =>
      window.frame.scene.controls.find(
        (c) => c.stage === stage && c.action === "press:review",
      ),
    `access:/local/${id}`,
    { timeout: 15000 },
  );
  const { x, y, width, height } = await review.jsonValue();
  await page.mouse.click(x + width / 2, y + height / 2);
  return { attempt, request, id };
}

/** The page's own dialog opens at the request of the card, too. */
export async function verifyReview(desk) {
  await reviewSecond(desk);
  const queue = desk.page
    .getByRole("dialog", { name: "Access control" })
    .getByRole("complementary", { name: "Access requests" });
  await queue.locator('[aria-current="true"]').getByText(probe).waitFor();
  assert.equal(await queue.getByText(earlier).count(), 1);
}

/** The panel in the running application, with a real request to decide. */
export async function verifyAccessWorld(desk) {
  const { page, failures } = desk;
  await page.waitForFunction(() => globalThis.secure);
  const { attempt, request, id: first } = await reviewSecond(desk);
  const status = async (id) => (await attempt("access.status", { id })).status;
  // Pictures that take too long lock it too, on a machine this busy.
  const ready = () =>
    page.waitForFunction(
      () => globalThis.secure.host.trusted.state.status === "ready",
    );
  // IPP says when a question could be read. Only then it can be decided.
  const selected = (id) =>
    page.waitForFunction(
      (id) => globalThis.secure.desk.page().detail?.id === id,
      id,
    );
  const read = async (id) => {
    await selected(id);
    await page.waitForFunction(() => {
      const { seen, desk } = globalThis.secure;
      return seen && seen === desk.page().question;
    });
    await ready();
  };
  const gone = () =>
    page.waitForFunction(
      () => globalThis.secure.host.trusted.state.status === "hidden",
    );
  const said = (text) =>
    page.waitForFunction(
      (text) => globalThis.secure.desk.page().message?.text === text,
      text,
      { timeout: 10000 },
    );
  // What the page asked the Shell to do, apart from telling what it shows.
  const asked = () =>
    page.evaluate(() =>
      globalThis.asked.filter((name) => name !== "screen.snapshot"),
    );

  // Review opened the panel, not the page's dialog, at the card's request.
  await ready();
  assert.equal(await page.getByRole("dialog").count(), 0);
  const chosen = () =>
    page.evaluate(
      () => globalThis.secure.desk.page().list.items.find((i) => i.current)?.id,
    );
  assert.equal(await chosen(), first);
  await read(first);
  // 922 by 626 pixels in the middle of the window, with Approve at the end.
  const panel = { x: 19, y: 27, width: 922, height: 626 };
  const approve = { x: panel.x + panel.width - 90, y: panel.y + 590 };

  // An event that a script made is not the user's, wherever it lands.
  await page.evaluate(({ x, y }) => {
    const canvas = document.querySelector("canvas:not(#loading)");
    const more = { bubbles: true, clientX: x, clientY: y, pointerId: 1 };
    for (const type of ["pointermove", "pointerdown", "pointerup"])
      canvas.dispatchEvent(new PointerEvent(type, more));
    for (const key of ["a", "Enter"])
      for (const type of ["keydown", "keyup"])
        canvas.dispatchEvent(new KeyboardEvent(type, { bubbles: true, key }));
  }, approve);
  await page.waitForTimeout(300);
  assert.equal(await status(first), "pending");

  // None of this may reach the Shell below.
  const before = await asked();
  assert.ok(before.includes("screen.press"));
  await page.mouse.move(panel.x + 500, panel.y + 300);
  await page.mouse.wheel(0, 240);
  await page.mouse.down();
  await page.mouse.move(panel.x + 300, panel.y + 200, { steps: 4 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  assert.deepEqual(await asked(), before);

  // The user's own key does. It opened with the keyboard in the panel.
  await read(first);
  await page.keyboard.press("d");
  await said("Request denied.");
  assert.equal(await status(first), "denied");

  // So does the user's own click, on the next request.
  const second = await request();
  const row = await page.waitForFunction((id) => {
    const { items } = globalThis.secure.drawn.list;
    const at = items.findIndex((item) => item.id === id);
    return at >= 0 && { at };
  }, second.id);
  // The user picks it in the list: rows of 68 pixels below two bars.
  const { at } = await row.jsonValue();
  await ready();
  await page.mouse.click(panel.x + 140, panel.y + 174 + at * 68);
  // A key that comes before the user could read it decides nothing.
  await selected(second.id);
  await page.keyboard.press("a");
  await said("This request has just appeared. Read it, then decide.");
  assert.equal(await status(second.id), "pending");
  await read(second.id);
  await page.mouse.move(approve.x, approve.y, { steps: 2 });
  await page.mouse.down();
  await page.mouse.up();
  await said("Request approved.");
  assert.equal(await status(second.id), "approved");
  const posted = await attempt(
    "notifications.post",
    { text: "Report ready" },
    notifications,
  );
  assert.equal(posted.error, undefined);

  await page.keyboard.press("Escape");
  await gone();
  // The user can close it while it takes nothing else, as when it appears.
  await page.keyboard.press("a");
  await page.waitForFunction(() =>
    ["fading", "settling"].includes(
      globalThis.secure.host.trusted.state.status,
    ),
  );
  await page.keyboard.press("Escape");
  await gone();
  await page.waitForTimeout(3200);
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.deepEqual(await asked(), before);
  assert.deepEqual(failures, []);
}
