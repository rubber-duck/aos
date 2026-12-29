import assert from "node:assert/strict";
import { test } from "node:test";
import { accessDesk } from "../../apps/ipp/web/access-desk.mjs";
import { accessState } from "./fixtures/access-state.mjs";

/**
 * An open desk whose host answers only when a test says so. Its user has read
 * every page, unless `reads` is false.
 */
function open(change = () => {}, reads = true) {
  const sent = [];
  const states = { "/local": accessState(), "/server": accessState() };
  const state = states["/local"];
  Object.assign(states["/server"], { remote: true, pending: [], history: [] });
  change(state);
  const desk = accessDesk({
    post: (m) => sent.push(m),
    changed() {
      if (reads) desk.seen(desk.page().question);
    },
  });
  const notify = (version, scope = "/local") =>
    desk.receive({
      count: 1,
      counts: { "/local": state.pending.length, "/server": 0 },
      changed: scope,
      version,
    });
  const answer = (error) =>
    desk.receive({
      state: structuredClone(states[sent.at(-1).scope]),
      ...(error && { error }),
    });
  notify(1);
  desk.open();
  assert.deepEqual(sent, [
    { scope: "/local", op: "read", policyVersion: undefined },
  ]);
  answer();
  sent.length = 0;
  const all = (blocks) =>
    blocks.flatMap((b) => [b, ...all(b.blocks ?? []), ...(b.items ?? [])]);
  const ui = {
    tab(name) {
      desk
        .page()
        .tabs.find((t) => t.name === name)
        .press();
      answer();
      sent.length = 0;
    },
    list: () => desk.page().list.items.map((i) => i.title),
    chosen: () => desk.page().list.items.find((i) => i.current)?.title,
    choose: (title) =>
      desk
        .page()
        .list.items.find((i) => i.title === title)
        .press(),
    block: (id) => all(desk.page().detail.blocks).find((b) => b.id === id),
    action: (id) => desk.page().detail.bar.actions.find((a) => a.id === id),
    actions: () =>
      desk.page().detail.bar.actions.map((a) => [a.label, a.key ?? ""]),
    title: () =>
      (
        desk.page().detail.empty?.title ??
        desk.page().detail.blocks.find((b) => b.kind === "heading").text
      ).trim(),
  };
  return { desk, state, sent, notify, answer, ui };
}

test("a decision names the request and whether it may share", () => {
  const { sent, answer, ui, desk } = open();
  assert.equal(
    ui.title(),
    "Allow /apps/build-watch to post notifications and share that with others?",
  );
  assert.deepEqual(ui.actions(), [
    ["Deny", "d"],
    ["Approve without sharing", "w"],
    ["Approve and share", "a"],
  ]);
  const of = (op, delegable) => ({
    scope: "/local",
    op,
    policyVersion: 7,
    id: "one",
    authority: "connection",
    delegable,
  });
  for (const [id, expected] of [
    ["approve", of("approve", true)],
    ["unshared", of("approve", false)],
    ["deny", of("deny", false)],
  ]) {
    ui.action(id).press();
    assert.equal(desk.page().busy, true);
    // Nothing else goes out while the host works on the first.
    ui.action("approve").press();
    desk.page().tabs[1].press();
    assert.deepEqual(sent, [expected]);
    answer();
    sent.length = 0;
  }
  ui.choose("/apps/chat");
  assert.deepEqual(ui.actions(), [
    ["Deny", "d"],
    ["Approve", "a"],
  ]);
  ui.action("approve").press();
  assert.equal(sent[0].id, "two");
  assert.equal(sent[0].delegable, false);
});

test("a decision stays down until the host has said what became of it", () => {
  const { answer, ui } = open();
  const outcomes = () =>
    ["deny", "unshared", "approve"].map((id) => ui.action(id).outcome);
  assert.deepEqual(outcomes(), [undefined, undefined, undefined]);
  ui.action("deny").press();
  assert.deepEqual(outcomes(), ["held", undefined, undefined]);
  answer("This request has changed.");
  assert.deepEqual(outcomes(), ["failed", undefined, undefined]);
  ui.action("approve").press();
  assert.deepEqual(outcomes(), [undefined, undefined, "held"]);
  // It was sent, and nobody can say whether the host has got it.
  answer("Peer disconnected; outcome unknown");
  assert.deepEqual(outcomes(), [undefined, undefined, "unknown"]);
  // It belongs to that request, not to whatever comes next.
  ui.choose("/apps/chat");
  assert.equal(ui.action("approve").outcome, undefined);
});

test("a new request never takes the place of the one on screen", () => {
  const { state, sent, notify, answer, ui } = open();
  ui.choose("/apps/chat");
  state.pending.unshift({ ...state.pending[0], id: "zero" });
  state.version = 2;
  notify(2);
  answer();
  assert.equal(ui.list().length, 3);
  assert.equal(ui.chosen(), "/apps/chat");
  // Nor does another one when it goes away.
  state.pending = state.pending.filter((r) => r.id !== "two");
  state.version = 3;
  notify(3);
  answer();
  sent.length = 0;
  assert.equal(ui.chosen(), undefined);
  assert.equal(ui.title(), "Select a request");
});

test("a change that arrives during a read is read again", () => {
  const { state, sent, notify, answer, desk } = open();
  state.version = 2;
  notify(2);
  assert.equal(sent.length, 1);
  notify(3);
  assert.equal(sent.length, 1);
  answer();
  assert.equal(sent.length, 2);
  state.version = 3;
  answer();
  assert.equal(sent.length, 2);
  assert.equal(desk.page().busy, false);
});

test("letters decide and arrows move, only among requests", () => {
  const { sent, answer, ui, desk } = open();
  assert.equal(desk.key("ArrowDown"), true);
  assert.equal(ui.chosen(), "/apps/chat");
  // This one didn't ask to share anything.
  desk.key("w");
  // Holding a key down is not a decision.
  desk.key("a", true);
  assert.deepEqual(sent, []);
  desk.key("ArrowUp");
  desk.key("w");
  assert.deepEqual(
    sent.map(({ id, delegable }) => [id, delegable]),
    [["one", false]],
  );
  answer();
  sent.length = 0;
  desk.key("ArrowRight");
  assert.equal(ui.chosen(), "/apps/reporter");
  desk.key("a");
  assert.equal(desk.key("x"), false);
  ui.tab("Roles");
  assert.equal(desk.key("a"), false);
  assert.deepEqual(sent, []);
});

test("without an approval grant there is nothing to decide with", () => {
  const { sent, ui, desk } = open((state) => {
    state.approvalGrant = undefined;
  });
  assert.deepEqual(ui.actions(), [["Manage approvals", ""]]);
  desk.key("a");
  assert.deepEqual(sent, []);
  ui.action("manage").press();
  assert.equal(desk.page().tabs.find((t) => t.current).id, "Approvals");
});

test("sharing is chosen anew for every role and actor", () => {
  const { sent, answer, ui, desk } = open();
  ui.tab("Assignments");
  const option = () => desk.page().detail.bar.option;
  assert.equal(option().disabled, true);
  ui.block("role").change("role:health-check");
  option().change(true);
  assert.equal(desk.page().detail.note.open, true);
  ui.block("role").change("role:progress-reporter");
  assert.equal(option().checked, false);
  option().change(true);
  ui.choose("/apps/chat");
  assert.equal(option().checked, false);
  option().change(true);
  ui.action("assign").press();
  assert.equal(ui.action("assign").outcome, "held");
  assert.deepEqual(sent, [
    {
      scope: "/local",
      op: "assign",
      policyVersion: 7,
      subject: "id:chat",
      role: "role:progress-reporter",
      delegable: true,
    },
  ]);
  // It failed, so the choice is still there and can be tried again.
  answer("Policy changed");
  assert.equal(ui.action("assign").outcome, "failed");
  ui.block("role").change("role:health-check");
  assert.equal(ui.action("assign").outcome, undefined);
  ui.block("role").change("role:progress-reporter");
  ui.action("assign").press();
  answer();
  assert.equal(ui.action("assign").outcome, undefined);
  assert.equal(ui.block("role").value, undefined);
  // What it has already cannot be given twice.
  ui.choose("/apps/reporter");
  ui.block("role").change("role:progress-reporter");
  assert.equal(ui.action("assign").disabled, true);
});

test("a new role keeps what was typed until it exists", () => {
  const { sent, answer, ui, desk } = open();
  ui.tab("Roles");
  desk.page().list.action.press();
  const create = () => ui.action("create");
  ui.block("name").change("  release-notes ");
  ui.block("target").change("id:chat");
  ui.block("action/get-state").change(true);
  // Another target has other actions.
  ui.block("target").change("id:notifications");
  assert.equal(create().disabled, true);
  ui.block("action/notifications.post").change(true);
  ui.block("action/get-state").change(true);
  create().press();
  assert.deepEqual(sent, [
    {
      scope: "/local",
      op: "create",
      policyVersion: 7,
      name: "release-notes",
      note: "",
      target: "id:notifications",
      actions: ["get-state", "notifications.post"],
    },
  ]);
  answer("role revision conflict");
  assert.match(desk.page().message.text, /Choose another role name/);
  assert.equal(ui.block("name").value, "  release-notes ");
});

test("a form without its target cannot be sent", () => {
  const { state, sent, answer, ui, desk } = open();
  ui.tab("Roles");
  desk.page().list.action.press();
  ui.block("name").change("release-notes");
  ui.block("target").change("id:chat");
  ui.block("action/health").change(true);
  ui.action("create").press();
  state.targets = state.targets.filter((t) => t.id !== "id:chat");
  state.roles = state.roles.filter((r) => r.target !== "id:chat");
  answer("Policy changed");
  sent.length = 0;
  assert.equal(ui.action("create").disabled, true);
  ui.action("create").press();
  assert.deepEqual(sent, []);
});

test("withdrawing names one grant, whatever the filter says", () => {
  const { sent, answer, ui, desk } = open();
  ui.tab("Approvals");
  const { search } = desk.page().list;
  const filter = (id) => search.blocks.find((b) => b.id === id);
  filter("from").change("20/");
  assert.equal(ui.list().length, 1, "an unfinished date hides nothing");
  filter("from").change("2030-01-01");
  assert.equal(ui.title(), "No matching grants");
  filter("from").change("2020-01-01");
  ui.action("withdraw").press();
  assert.equal(ui.action("withdraw").outcome, "held");
  answer();
  assert.equal(ui.action("withdraw").outcome, undefined);
  desk.page().top.action.press();
  assert.deepEqual(
    sent.map(({ scope, policyVersion, ...rest }) => rest),
    [
      { op: "revoke-issued", issued: "issued:1" },
      { op: "revoke-approval", authority: "connection" },
    ],
  );
});

test("the server's requests are kept apart from this tab's", () => {
  const { sent, answer, ui, desk } = open();
  desk
    .page()
    .scopes.find((s) => s.id === "/server")
    .press();
  assert.deepEqual(sent, [
    { scope: "/server", op: "read", policyVersion: undefined },
  ]);
  // Without its data there is nothing to press.
  assert.equal(desk.page().detail, undefined);
  answer();
  assert.equal(ui.title(), "No pending requests");
});

test("Review opens the request it was pressed for", () => {
  const { sent, answer, ui, desk } = open();
  const [first, second] = accessState().pending;
  const review = (id, scope = "/local") => {
    desk.open({ scope, id });
    assert.equal(sent.at(-1).scope, scope);
    answer();
  };
  review(second.id);
  assert.equal(ui.chosen(), second.subject.address);
  review(first.id);
  assert.equal(ui.chosen(), first.subject.address);
  // Another request must not take the place of one that is gone.
  review("decided");
  assert.equal(ui.chosen(), undefined);
  assert.equal(ui.title(), "Select a request");
  assert.equal(desk.key("a"), true);
  assert.equal(sent.filter(({ op }) => op !== "read").length, 0);
  // It can be on a host that another request does not come from.
  review("decided", "/server");
  assert.equal(ui.title(), "No pending requests");
});

test("only a question that was read can be decided", () => {
  const { state, sent, notify, answer, ui, desk } = open(undefined, false);
  const early = () => {
    desk.key("a");
    ui.action("approve").press();
    assert.deepEqual(sent, []);
    assert.match(desk.page().message.text, /Read it, then decide/);
  };
  const read = () => desk.seen(desk.page().question);
  // It is selected, but the screen still shows the page that was loading.
  early();
  read();
  // So is the next one, while the screen still shows the first.
  desk.key("ArrowDown");
  assert.equal(ui.chosen(), "/apps/chat");
  early();
  read();
  // Its role changes, and the screen still shows the old permissions.
  state.version = 2;
  state.policyVersion += 1;
  notify(2);
  answer();
  sent.length = 0;
  early();
  read();
  desk.key("a");
  assert.deepEqual(
    sent.map(({ op, id, policyVersion }) => [op, id, policyVersion]),
    [["approve", "two", state.policyVersion]],
  );
  // Opened again, it has to be read again.
  answer();
  desk.close();
  desk.open();
  answer();
  sent.length = 0;
  early();
});
