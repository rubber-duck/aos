// Access control without a look. It keeps what is selected and typed, talks to
// the host over a private port and describes the page as plain blocks, which
// the IPP panel draws. Nothing here decides who may press a control: whoever
// draws the page has to make sure that only the user can.
import {
  capital,
  choices,
  decisions,
  feedback,
  grantedRole,
  holds,
  hosts,
  impact,
  kindOf,
  lifetime,
  matching,
  outcomes,
  permissionsOf,
  permitted,
  plural,
  question,
  sharingTerms,
  subjectOf,
  summary,
  targetOf,
  waitingScope,
} from "./access-rules.mjs";

const text = (value, more) => ({ kind: "text", text: value, ...more });
const lead = (value) => text(value, { lead: true });
const code = (value) => ({ kind: "code", text: value });
const heading = (value) => ({ kind: "heading", text: value });
const mark = (value, tone) => ({ kind: "state", text: value, tone });
const section = (title, ...blocks) => ({ kind: "section", title, blocks });
// Pairs of a name and its values. A value is a text, a code or a tag.
const facts = (...rows) => ({ kind: "facts", rows });
const tag = (value) => ({ tag: value });
const exact = (value) => ({ code: value });
const effects = (permissions, existing = new Set()) => ({
  kind: "effects",
  items: permissions.map(({ action, title, effect }) => ({
    title,
    code: action,
    tag: existing.has(action) ? "already permitted" : undefined,
    lines: [effect],
  })),
});
const stamp = (time, words) => new Date(time).toLocaleString([], words);
const tabs = ["Requests", "Assignments", "Roles", "Approvals"];

/**
 * `post` sends a message to the host and `changed` says that `page` has
 * something new to show. Whoever draws a page says with `seen` which question
 * the user had time to read.
 */
export function accessDesk({ post, changed }) {
  const revisions = new Map();
  let counts = { "/local": 0 };
  let scope = "/local",
    tab = "Requests",
    opened = false,
    state,
    busy,
    message,
    read;

  // What the user chose. It outlives a refresh, but not a change of the tab.
  let folds, requests, person, role, form, record, filter;
  // The control that was pressed last, what it was about, and what became of it:
  // held, failed or unknown.
  let pressed;
  let chosen, created;
  function fresh() {
    folds = new Set();
    requests = { list: "pending", selected: {}, entered: false };
    role = form = record = undefined;
    filter = { grant: "", person: "", from: "", before: "" };
  }
  fresh();
  person = undefined;

  /** `control` asks for it, and shows what becomes of that. */
  function send(op, details = {}, control) {
    if (busy) return;
    busy = op;
    if (control) pressed = { ...control, outcome: "held" };
    if (op === "create") created = details.name;
    post({ scope, op, policyVersion: state?.policyVersion, ...details });
    changed();
  }
  const say = (value, error = false) => {
    message = value
      ? { text: value, error, n: (message?.n ?? 0) + 1 }
      : undefined;
  };
  function select(name) {
    if (busy) return;
    tab = name;
    fresh();
    say();
    send("read");
  }
  function visit(address) {
    if (busy || scope === address) return;
    scope = address;
    state = undefined;
    select("Requests");
  }
  /** Do something to the page only. */
  const local =
    (work) =>
    (...values) => {
      if (busy && busy !== "read") return;
      work(...values);
      changed();
    };
  const toggle = (id) =>
    local(() => {
      if (!folds.delete(id)) folds.add(id);
    });
  const fold = (id, title, blocks, more) => ({
    kind: "fold",
    id,
    title,
    blocks,
    open: folds.has(id),
    press: toggle(id),
    ...more,
  });

  const items = () => state[requests.list];
  /** Which request the detail is about. Never one that took its place. */
  function current() {
    const { list, selected, entered } = requests;
    const all = items();
    return (
      all.find((item) => item.id === selected[list]) ??
      (!entered || list === "history" ? all[0] : undefined)
    );
  }
  const choose = local((item) => {
    if (item.id !== current()?.id) {
      folds.clear();
      say();
    }
    requests.selected[requests.list] = item.id;
  });
  const switchTo = local((list) => {
    if (list === requests.list) return;
    requests.list = list;
    requests.entered = false;
    folds.clear();
    say();
    settle();
  });
  // From here on only the user changes what is selected among the pending.
  function settle() {
    if (!state) return;
    requests.selected[requests.list] = current()?.id;
    requests.entered = true;
  }
  /** Names what the user would decide: one request under one policy. */
  function asks() {
    const item = tab === "Requests" && state ? current() : undefined;
    if (item?.status === "pending" && state.approvalGrant)
      return [scope, item.id, state.policyVersion, state.approvalGrant].join();
  }
  // Drawing takes time, so what is selected can be ahead of the screen. A
  // press only counts for the question that the user had time to see.
  function decide(op) {
    const question = asks();
    if (!question || busy) return;
    const item = current();
    if (op === "unshared" && (!item.sharing || holds(state, item))) return;
    if (read !== question) {
      say("This request has just appeared. Read it, then decide.");
      changed();
      return;
    }
    send(
      op === "deny" ? op : "approve",
      {
        id: item.id,
        authority: state.approvalGrant,
        delegable: op === "approve" && !!item.sharing,
      },
      { id: op, about: item.id },
    );
  }
  // `press` of a control elsewhere. Here that is what it does.
  const outcome = (id, about) =>
    pressed?.id === id && pressed.about === about
      ? { outcome: pressed.outcome }
      : {};
  /** A control that asks the host for one change, `about` one thing. */
  const asking = (id, about, op, details, more) => ({
    id,
    ...more,
    ...outcome(id, about),
    press: () => send(op, details, { id, about }),
  });
  const decision = (op, label, icon, style) => ({
    id: op,
    label,
    icon,
    style,
    ...outcome(op, current()?.id),
    key: decisions[op],
    press: () => decide(op),
  });

  function request(item) {
    const { role, subject, status, permissions, sharing } = item;
    const pending = status === "pending";
    const held = pending && holds(state, item);
    const existing = held
      ? new Set(role.actions)
      : pending
        ? permitted(state, role, subject.id)
        : new Set();
    const blocks = [
      ...(pending
        ? []
        : [
            mark(
              status === "replaced"
                ? "Replaced by a later approval"
                : outcomes[status],
              status,
            ),
          ]),
      pending
        ? { ...heading(question(item, held)), question: asks() }
        : heading(capital(subjectOf(item))),
      {
        kind: "quote",
        parts: [
          {
            title: "Why it asks, in its own words",
            lines: [item.purpose, item.reason],
          },
          ...(sharing
            ? [
                {
                  title: "Who it would share with, in its own words",
                  lines: [sharing],
                },
              ]
            : []),
        ],
      },
      section(
        pending ? "If you approve" : "What it covers",
        facts(
          ...(pending ? [] : [["For", subject.address]]),
          ["On", item.target],
          ...permissions.map(({ action, title, effect }) => [
            permissions.length === 1 ? "It can" : title,
            effect,
            ...(existing.has(action) ? [tag("already permitted")] : []),
            exact(action),
          ]),
          ...(sharing ? [["Delegation", sharingTerms(state, item)]] : []),
          ["Lasts", lifetime(state, subject.id)],
          ...(item.package
            ? [["Package", item.package.name + "@" + item.package.version]]
            : []),
        ),
      ),
      fold("details", "Details", [
        facts(
          ["Requested by", subject.address, exact(subject.id)],
          ...(item.package ? [["Build", exact(item.package.build)]] : []),
          ["Target", item.target, exact(role.target)],
          ["Role", `${role.name} · v${role.revision}`],
          ...(role.note ? [["Description", role.note]] : []),
          ["Requested", stamp(item.requested)],
          ...(pending
            ? []
            : [
                [
                  ["revoked", "replaced"].includes(status)
                    ? "Approved"
                    : outcomes[status],
                  stamp(item.decided),
                ],
              ]),
          ...(item.approval
            ? [
                [
                  "Issued grant",
                  item.approval.id,
                  exact("Approved by " + item.approval.approver.address),
                ],
              ]
            : []),
        ),
      ]),
    ];
    if (!pending) return { blocks };
    if (!state.approvalGrant)
      return {
        blocks,
        bar: {
          text: "Decisions are disabled on this connection.",
          actions: [
            {
              id: "manage",
              label: "Manage approvals",
              style: "primary",
              press: () => select("Approvals"),
            },
          ],
        },
      };
    // Access it holds anyway cannot be approved without the sharing.
    const both = sharing && !held;
    return {
      blocks,
      bar: {
        actions: [
          decision("deny", "Deny", "close"),
          ...(both
            ? [decision("unshared", "Approve without sharing", "check")]
            : []),
          decision(
            "approve",
            both ? "Approve and share" : "Approve",
            "check",
            "primary",
          ),
        ],
      },
    };
  }
  function nothing() {
    const history = requests.list === "history";
    if (items().length)
      return {
        title: "Select a request",
        text: "Choose a request from the list to review its permissions.",
      };
    if (!history)
      return {
        title: "No pending requests",
        text: "When an application requests access, its reasons and the permissions it needs will appear here.",
      };
    return {
      title: "No request history",
      text: state.remote
        ? "Server decisions for this login will appear here."
        : "Decisions from this tab will appear here.",
    };
  }
  function requestView() {
    const item = current();
    const history = requests.list === "history";
    return {
      list: {
        label: "Access requests",
        filters: ["pending", "history"].map((id) => ({
          id,
          name: capital(id),
          count: state[id].length,
          current: id === requests.list,
          press: () => switchTo(id),
        })),
        items: items().map((r) => ({
          id: r.id,
          title: r.subject.address,
          lines: [summary(r)],
          mark: stamp(r.decided ?? r.requested, {
            hour: "2-digit",
            minute: "2-digit",
          }),
          ...(history && {
            outcome: { text: outcomes[r.status], tone: r.status },
          }),
          current: r === item,
          press: () => choose(r),
        })),
      },
      detail: item ? { id: item.id, ...request(item) } : { empty: nothing() },
    };
  }

  // Give one actor another role, or take one away.
  const heldBy = (actor) =>
    state.assignments.filter((b) => b.subject === actor.id && !b.retired);
  const revoke = ({ id }, label) =>
    asking(
      `revoke/${id}`,
      id,
      "revoke",
      { binding: id },
      { label, style: "danger" },
    );
  function grant(actor, b) {
    const role = grantedRole(state, b);
    const target = targetOf(state, role);
    const { pinned, delegation } = b;
    const narrowed = pinned?.actions.some((a) => !role.actions.includes(a));
    return fold(
      `grant/${b.id}`,
      role.name,
      [
        role.actions.length
          ? effects(permissionsOf(state, role))
          : text("No effective actions."),
        ...(narrowed
          ? [text("Pinned actions · " + pinned.actions.join(", "))]
          : []),
        text(
          delegation
            ? `Delegated by ${delegation.issuedBy} from ${delegation.parent}. Only this actor registration can use it.`
            : lifetime(state, actor.id),
        ),
        {
          kind: "row",
          text: `Grant ${b.id} · revision ${role.revision} · ${target.id}`,
          action: b.managed ? revoke(b, "Revoke role") : undefined,
        },
      ],
      { boxed: true, on: target.address, tag: kindOf(b) || undefined },
    );
  }
  function retired({ binding }) {
    return {
      blocks: [
        mark("Retired actor", "expired"),
        heading(grantedRole(state, binding).name),
        lead(
          "The actor is gone. Other actors still use access that it shared.",
        ),
        section(
          "",
          facts(
            ["Grant", exact(binding.id)],
            ["Former subject", exact(binding.subject)],
          ),
        ),
      ],
      bar: { actions: [revoke(binding, "Revoke branch")] },
    };
  }
  function assignee(actor) {
    const held = heldBy(actor);
    const next = state.roles.find((r) => r.id === chosen?.role);
    const exists =
      !!next && held.some((b) => !b.delegation && b.role === next.id);
    const ready = !!next && !exists;
    const delegable = ready && !!chosen.delegable;
    const target = next && targetOf(state, next);
    return {
      blocks: [
        heading(actor.address),
        code(actor.id),
        section(
          "Roles it has",
          ...(held.length
            ? held.map((b) => grant(actor, b))
            : [text("No roles on these targets.")]),
        ),
        section(
          "Give it another role",
          {
            kind: "select",
            id: "role",
            label: "Role",
            placeholder: "Choose a role…",
            value: next?.id,
            options: state.roles.map(({ id, name }) => ({
              key: id,
              label: name,
            })),
            change: local((id) => {
              chosen = { role: id };
            }),
          },
          {
            kind: "reveal",
            id: "preview",
            open: !!next,
            blocks: next
              ? [
                  ...(next.note ? [text(next.note)] : []),
                  effects(
                    permissionsOf(state, next),
                    permitted(state, next, actor.id),
                  ),
                  text(lifetime(state, actor.id)),
                  code(
                    `On ${target.address} · ${target.id} · v${next.revision}`,
                  ),
                ]
              : [],
          },
        ),
      ],
      // The consequences are not obvious, so they show once this is on.
      note: {
        open: delegable,
        text: "Their access can outlive this actor. Revoke the parent grant to end the whole branch. Delegation rights are not restored on restart.",
      },
      bar: {
        option: {
          label: "Allow delegation",
          note: "It may share this access with other actors.",
          checked: delegable,
          disabled: !ready,
          change: local((on) => {
            chosen = { ...chosen, delegable: on };
          }),
        },
        actions: [
          {
            id: "assign",
            label: exists ? "Already assigned" : "Assign role",
            style: "primary",
            disabled: !ready,
            ...outcome("assign", `${actor.id} ${next?.id}`),
            press: () => {
              if (ready)
                send(
                  "assign",
                  { subject: actor.id, role: next.id, delegable },
                  { id: "assign", about: `${actor.id} ${next.id}` },
                );
            },
          },
        ],
      },
    };
  }
  function assignmentView() {
    const gone = state.assignments.filter((b) => b.retired && b.managed);
    const all = [
      ...state.actors,
      ...gone.map((binding) => ({
        id: binding.id,
        address: grantedRole(state, binding).name,
        binding,
      })),
    ];
    if (!all.length)
      return {
        detail: {
          empty: {
            title: "No eligible actors",
            text: state.remote
              ? "Start a chat to assign a role to its server agent."
              : "Open an application to assign a role.",
          },
        },
      };
    const now = all.find((a) => a.id === person) ?? all[0];
    return {
      list: {
        label: "Actors",
        items: all.map((actor) => ({
          id: actor.id,
          title: actor.address,
          lines: [
            actor.binding
              ? "Retired actor with active descendants"
              : plural(heldBy(actor).length, "role"),
          ],
          current: actor === now,
          press: local(() => {
            person = actor.id;
            folds.clear();
            if (chosen) chosen = { role: chosen.role };
          }),
        })),
      },
      detail: { id: now.id, ...(now.binding ? retired(now) : assignee(now)) },
    };
  }

  function editor() {
    form ??= { name: "", note: "", target: state.targets[0]?.id, actions: [] };
    const target = state.targets.find((t) => t.id === form.target);
    const set = (name) =>
      local((value) => {
        form = { ...form, [name]: value };
        if (name === "target") form.actions = [];
      });
    // The target can end while the form is open.
    const ready = !!target && !!form.name.trim() && form.actions.length > 0;
    return {
      form: true,
      blocks: [
        heading("New role"),
        {
          kind: "field",
          id: "name",
          label: "Role name",
          placeholder: state.remote
            ? "e.g. package-builder"
            : "e.g. progress-reporter",
          max: 48,
          value: form.name,
          change: set("name"),
        },
        text(
          "Use letters, numbers, dots, underscores or hyphens. Start with a letter or number.",
        ),
        {
          kind: "field",
          id: "note",
          label: "Description (optional)",
          placeholder: "When to grant this role",
          max: 500,
          value: form.note,
          change: set("note"),
        },
        {
          kind: "select",
          id: "target",
          title: "Target actor",
          label: "Target actor",
          value: form.target,
          options: state.targets.map(({ id, address }) => ({
            key: id,
            label: address,
          })),
          change: set("target"),
        },
        section(
          "What it allows",
          ...(target?.actions ?? []).map(({ action, effect }) => ({
            kind: "check",
            id: `action/${action}`,
            label: action,
            note: effect,
            checked: form.actions.includes(action),
            change: local((on) => {
              const rest = form.actions.filter((a) => a !== action);
              form = { ...form, actions: on ? [...rest, action] : rest };
            }),
          })),
        ),
      ],
      bar: {
        text: "Actors can request it. Nobody has it until you assign it.",
        actions: [
          {
            id: "create",
            label: "Create role",
            style: "primary",
            disabled: !ready,
            ...outcome("create", form.name),
            press: () => {
              if (!ready) return;
              // In the order in which the target lists them.
              const actions = target.actions
                .map((a) => a.action)
                .filter((a) => form.actions.includes(a));
              send(
                "create",
                {
                  name: form.name.trim(),
                  note: form.note.trim(),
                  target: form.target,
                  actions,
                },
                { id: "create", about: form.name },
              );
            },
          },
        ],
      },
    };
  }
  function existing(role) {
    const target = targetOf(state, role);
    const holders = state.assignments.filter(
      (b) => b.role === role.id && !b.retired,
    ).length;
    return {
      blocks: [
        heading(role.name),
        ...(role.note ? [lead(role.note)] : []),
        section(
          `What it allows on ${target.address}`,
          effects(permissionsOf(state, role)),
        ),
        fold("details", "Details", [
          facts(
            ["Target", target.address, exact(target.id)],
            ["Revision", String(role.revision)],
            ["Lasts", lifetime(state)],
          ),
        ]),
      ],
      bar: {
        text: holders
          ? `${plural(holders, "actor")} with this role.`
          : "Unused.",
        actions: [
          {
            id: "assign",
            label: "Assign to actor",
            style: "primary",
            press: () => {
              if (busy) return;
              chosen = { role: role.id };
              select("Assignments");
            },
          },
        ],
      },
    };
  }
  function roleView() {
    const now =
      role === "new"
        ? undefined
        : (state.roles.find((r) => r.id === role) ??
          state.roles.find((r) => r.name === created) ??
          state.roles[0]);
    const open = (id) =>
      local(() => {
        role = id;
        folds.clear();
      });
    return {
      list: {
        label: "Roles",
        action: {
          id: "new",
          label: "New role",
          icon: "write",
          current: !now,
          press: open("new"),
        },
        items: state.roles.map((r) => ({
          id: r.id,
          title: r.name,
          lines: [targetOf(state, r).address],
          current: r === now,
          press: open(r.id),
        })),
        foot: (state.unavailableRoles ?? []).map((name) =>
          text(name + " is unavailable. Its name remains reserved."),
        ),
      },
      detail: now
        ? { id: now.id, ...existing(now) }
        : { id: "new", ...editor() },
    };
  }

  // A filter is only a way to find an issuance. Never send it as a selector
  // for revocation. A later matching decision must be reviewed separately.
  function approvalView() {
    const { approvalRoot, approvalGrant, issued } = state;
    // A date that isn't complete yet leaves everything in the list.
    const date = (value) => (Number.isNaN(Date.parse(value)) ? "" : value);
    const found = matching(issued, {
      ...filter,
      from: date(filter.from),
      before: date(filter.before),
    });
    const now = found.find((g) => g.id === record) ?? found[0];
    const { grants, people } = choices(issued);
    const pick = (id, label, options) => ({
      kind: "select",
      id,
      title: label,
      label,
      value: filter[id],
      options: [
        { key: "", label: "All" },
        ...Array.from(options, ([key, label]) => ({ key, label })),
      ],
      change: set(id),
    });
    const set = (id) =>
      local((value) => {
        filter = { ...filter, [id]: value };
      });
    const day = (id, label) => ({
      kind: "field",
      id,
      label,
      placeholder: "2026-12-24 18:00",
      max: 16,
      value: filter[id],
      wrong: !!filter[id] && !date(filter[id]),
      change: set(id),
    });
    const stop = (id, authority, more) =>
      asking(id, authority, "revoke-approval", { authority }, more);
    return {
      top: {
        on: !!approvalGrant,
        state: approvalGrant ? "Approvals are on" : "Decisions are disabled",
        text: approvalGrant
          ? "This connection can approve and deny requests."
          : "Nobody can decide requests on this connection.",
        action: approvalGrant
          ? stop("stop", approvalGrant, { label: "Stop approvals here" })
          : asking(
              "enable",
              undefined,
              "enable-approval",
              {},
              { label: "Enable approvals", style: "primary" },
            ),
        details: approvalRoot
          ? fold("authority", "Details", [
              facts(
                ...(approvalGrant
                  ? [["This connection", exact(approvalGrant)]]
                  : []),
                ["Approval branch", exact(approvalRoot)],
              ),
              text(
                "Stopping decisions leaves existing grants in place. Operators can still manage assignments directly.",
              ),
              {
                kind: "row",
                text: state.remote
                  ? "Revoking the branch stops decisions across this login and stays disabled on restart."
                  : "Revoking the branch stops decisions in this tab and on future loads of this profile.",
                action: stop("revoke-branch", approvalRoot, {
                  label: "Revoke approval branch",
                  style: "danger",
                }),
              },
            ])
          : undefined,
      },
      list: {
        label: "Issued access",
        title: { text: "Issued access", count: found.length },
        search: issued.length
          ? fold("filter", "Filter", [
              pick("grant", "Approval grant or branch", grants),
              pick("person", "Approver", people),
              day("from", "Issued from"),
              day("before", "Issued before"),
            ])
          : undefined,
        items: found.map((g) => ({
          id: g.id,
          title: g.subject.address,
          lines: [`${g.role} · ${impact(state, g).status}`],
          current: g === now,
          press: local(() => {
            record = g.id;
            folds.delete("details");
          }),
        })),
      },
      detail: now
        ? { id: now.id, ...issuance(now) }
        : {
            empty: issued.length
              ? {
                  title: "No matching grants",
                  text: "Change the filter to see other grants.",
                }
              : {
                  title: "Nothing issued yet",
                  text: "Every request you approve appears here, so you can withdraw it later.",
                },
          },
    };
  }
  function issuance(g) {
    const { affected } = impact(state, g);
    return {
      blocks: [
        heading(`${g.subject.address} as ${g.role}`),
        lead(`Approved ${stamp(g.issuedAt)} by ${g.approver.address}`),
        section(`What it allows on ${g.target}`, effects(g.permissions)),
        ...(affected.length
          ? [
              section("Withdrawing it ends access for", {
                kind: "effects",
                items: affected.map(({ id, name, remaining }) => ({
                  title: name,
                  code: id,
                  lines: remaining.length
                    ? [
                        "Also permitted by other grants · " +
                          remaining.join(", "),
                      ]
                    : [],
                })),
              }),
            ]
          : []),
        fold("details", "Details", [
          facts(
            ["Issued", exact("Grant " + g.id + (g.saved ? " · saved" : ""))],
            ["Request", exact(g.request), `Revision ${g.revision}`],
            ["Recipient", g.subject.address, exact(g.subject.id)],
            ["Resource", exact(g.resource)],
            ["Approver", g.approver.address, exact(g.approver.id)],
            ["Approval grant", exact(g.authority)],
            ["Branch", exact(g.ancestors.join(" → "))],
            ["Delegation", g.delegable ? "Allowed at issuance" : "Not allowed"],
          ),
        ]),
      ],
      bar: {
        text: "Independent grants still apply. Accepted work may continue.",
        actions: [
          asking(
            "withdraw",
            g.id,
            "revoke-issued",
            { issued: g.id },
            { label: "Withdraw grant", style: "danger" },
          ),
        ],
      },
    };
  }

  const views = {
    Requests: requestView,
    Assignments: assignmentView,
    Roles: roleView,
    Approvals: approvalView,
  };
  return {
    /** `request` is the one to start with. Otherwise it is the first. */
    open(request) {
      opened = true;
      if (busy) return;
      const next = request?.scope ?? waitingScope(counts, scope);
      if (next !== scope) state = undefined;
      scope = next;
      select("Requests");
      if (!request) return;
      // If it has been decided meanwhile, another must not take its place.
      requests.selected.pending = request.id;
      requests.entered = true;
    },
    close() {
      opened = false;
      read = undefined;
    },
    /** The user had time to read this question. It counts until another. */
    seen(question) {
      read = question;
    },
    /** What the host sent. */
    receive(data) {
      if (data.count !== undefined) {
        revisions.set(data.changed, data.version);
        counts = data.counts;
        // Incoming requests must not displace a decision under the pointer.
        if (data.changed === scope && opened && tab === "Requests" && !busy)
          send("read");
        else changed();
        return;
      }
      const op = busy;
      busy = undefined;
      const { error } = data;
      // What was asked for has happened. If not, it did not, or the connection
      // broke before the host could say so.
      if (pressed?.outcome === "held" && op !== "read")
        pressed = error && {
          ...pressed,
          outcome: /outcome unknown/.test(error) ? "unknown" : "failed",
        };
      // The next actor starts with an empty choice.
      if (op === "assign" && !error) chosen = undefined;
      const typed = op === "create" && error && !/Policy changed/.test(error);
      if (typed && /role revision conflict/.test(error))
        say("This name is in use. Choose another role name.", true);
      else say(error || feedback[op], !!error);
      state = data.state;
      if (op === "create" && !error) role = form = undefined;
      if (state && tab === "Requests") {
        settle();
        // A newer change can arrive while a read or a decision is in flight.
        // Refresh only if that notification wasn't covered by the response.
        if (state.version < revisions.get(scope)) {
          send("read");
          return;
        }
      }
      changed();
    },
    /** A key that no control took. It says whether it meant something. */
    key(name, repeat = false) {
      if (tab !== "Requests" || !state || busy) return false;
      const op = Object.keys(decisions).find((d) => decisions[d] === name);
      const step = { ArrowDown: 1, ArrowUp: -1 }[name];
      if (op) {
        if (!repeat) decide(op);
      } else if (step) {
        const all = items();
        const now = current();
        const next = now
          ? all[all.indexOf(now) + step]
          : all.at(step === 1 ? 0 : -1);
        if (next) choose(next);
      } else if (name === "ArrowRight" || name === "ArrowLeft") {
        if (!repeat)
          switchTo(requests.list === "pending" ? "history" : "pending");
      } else return false;
      return true;
    },
    page() {
      const several = Object.keys(counts).length > 1;
      return {
        question: asks(),
        busy: !!busy && busy !== "read",
        scopes: several
          ? Object.entries(counts).map(([address, n]) => ({
              id: address,
              name: hosts[address]?.name ?? address,
              about: hosts[address]?.about ?? address,
              count: n,
              current: address === scope,
              press: () => visit(address),
            }))
          : [],
        tabs: tabs.map((name) => ({
          id: name,
          name,
          count: name === "Requests" ? counts[scope] : 0,
          current: name === tab,
          press: () => {
            if (name !== tab) select(name);
          },
        })),
        message,
        // Without a state there is only a way to ask for it again.
        ...(state
          ? views[tab]()
          : busy
            ? {}
            : {
                retry: {
                  id: "refresh",
                  label: "Refresh",
                  press: () => select(tab),
                },
              }),
      };
    },
  };
}
