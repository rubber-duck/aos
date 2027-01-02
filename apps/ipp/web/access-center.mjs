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
import { colorsOf } from "./cyber-glass.mjs";
import { iconSvg } from "./icons.mjs";
import { properties } from "./schemes.mjs";

// The embedding page and the AOS worker are trusted. Actor code lives in
// separate opaque-origin workers. Keep policy off the IPP canvas, its input
// targets and the ordinary actor channels, including window.postMessage.
function node(tag, className = "", ...children) {
  const element = document.createElement(tag);
  element.className = className;
  element.append(...children);
  return element;
}

function button(label, click, style) {
  const element = node("button", style, label);
  element.type = "button";
  element.onclick = (event) => {
    if (event.isTrusted && event.detail <= 1) click();
  };
  return element;
}

function choose(label, items, selected) {
  const select = node("select");
  select.setAttribute("aria-label", label);
  for (const { id, address, name } of items)
    select.add(new Option(address ?? name, id));
  if (items.some((item) => item.id === selected)) select.value = selected;
  return select;
}

const field = (text, control) => node("label", "field", text, control);
const paragraph = (text, style = "") => node("p", style, text);
const heading = (text) => node("h2", "", text);
const section = (title, ...children) =>
  node("section", "part", node("h3", "", title), ...children);

/** Pairs of a name and its values. An exact ID goes on a line of its own. */
function facts(...pairs) {
  const list = node("dl", "facts");
  for (const [name, ...values] of pairs)
    list.append(node("dt", "", name), node("dd", "", ...values));
  return list;
}
const exact = (id) => node("code", "", id);

/** Once `fold` is open, scroll as far as it takes to see it. */
function reveal(fold, element = fold) {
  fold.ontransitionend = (event) => {
    if (event.target === fold && fold.offsetHeight)
      element.scrollIntoView({ block: "nearest", behavior: "smooth" });
  };
}
// The content slides open under its button. The page grows with it.
let folds = 0;
function expander(title, content, { open = false, style = "" } = {}) {
  const inner = node("div", "inner", ...content);
  const fold = node("div", "fold", inner);
  fold.id = `fold-${++folds}`;
  const element = node("div", `expander ${style}`);
  function set(next) {
    open = next;
    toggle.setAttribute("aria-expanded", String(open));
    fold.inert = !open;
  }
  const toggle = button("", () => set(!open), "toggle");
  toggle.append(iconSvg("expand"), ...[title].flat());
  toggle.setAttribute("aria-controls", fold.id);
  reveal(fold, element);
  set(open);
  element.append(toggle, fold);
  return element;
}

// Every tab looks the same: a list, what is selected in it, and at the bottom
// what can be done with that. The bar at the bottom never scrolls away.
function pane(content, bar) {
  return [
    node("div", "scroll", content),
    ...(bar ? [node("footer", "bar", ...bar)] : []),
  ];
}
function row(title, lines, mark) {
  return [
    node("strong", "", title),
    ...(mark ? [mark] : []),
    ...lines.map((line) => node("span", "permission-list", line)),
  ];
}
/** A list with its detail. `show` gets the selected item and fills the pane. */
function browser({ label, before = [], after = [], items, first, line, show }) {
  const rows = node("div", "rows");
  const detail = node("div", "detail");
  const list = node("aside", "queue", ...before, rows, ...after);
  list.setAttribute("aria-label", label);
  function select(item, focus) {
    for (const element of rows.querySelectorAll(".request")) {
      const active = element.dataset.id === item?.id;
      element.setAttribute("aria-current", String(active));
      if (active && focus) element.focus();
    }
    detail.replaceChildren(...show(item));
  }
  for (const item of items) {
    const element = button("", () => select(item), "request");
    element.dataset.id = item.id;
    element.append(...line(item));
    rows.append(element);
  }
  rows.onkeydown = (event) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    const now = items.findIndex((i) => i.id === event.target.dataset.id);
    if (!step || now < 0) return;
    event.preventDefault();
    if (items[now + step]) select(items[now + step], true);
  };
  select(first);
  return { element: node("section", "requests", list, detail), select };
}

// For access the operator gives unasked. An actor asks for this in its request.
// The consequences are not obvious, so they show once this is on.
function delegationOption() {
  const box = node("input", "delegable");
  box.type = "checkbox";
  box.setAttribute("aria-label", "Allow delegation");
  const option = node(
    "label",
    "permission",
    box,
    node(
      "span",
      "",
      "Allow delegation",
      paragraph("It may share this access with other actors."),
    ),
  );
  const note = node(
    "div",
    "fold note",
    node(
      "div",
      "inner",
      paragraph(
        "Their access can outlive this actor. Revoke the parent grant to end the whole branch. Delegation rights are not restored on restart.",
      ),
    ),
  );
  note.dataset.open = "false";
  box.onchange = () => {
    note.dataset.open = String(box.checked);
  };
  return { box, option, note };
}

/** What an access permits, in words, with the exact action behind each. */
function effects(permissions, existing = new Set()) {
  return node(
    "div",
    "effects",
    ...permissions.map(({ action, title, effect }) =>
      node(
        "div",
        "effect",
        node("strong", "", title),
        node("code", "", action),
        ...(existing.has(action)
          ? [node("span", "tag", "already permitted")]
          : []),
        paragraph(effect),
      ),
    ),
  );
}
function stamp(time, words = {}) {
  const date = new Date(time);
  const element = node("time", "", date.toLocaleString([], words));
  element.dateTime = date.toISOString();
  return element;
}

function decision(op, label, icon, decide, style) {
  const command = button("", () => decide(op), style);
  const at = label.toLowerCase().indexOf(decisions[op]);
  command.setAttribute("aria-label", label);
  command.setAttribute("aria-keyshortcuts", label[at].toUpperCase());
  command.append(
    iconSvg(icon),
    label.slice(0, at),
    node("u", "", label[at]),
    label.slice(at + 1),
  );
  return command;
}

function requestDetails(state, item, decide, manage, open) {
  const { role, subject, status, permissions, sharing } = item;
  const pending = status === "pending";
  const held = pending && holds(state, item);
  const existing = held
    ? new Set(role.actions)
    : pending
      ? permitted(state, role, subject.id)
      : new Set();
  const reason = node(
    "section",
    "statement",
    node("h3", "", "Why it asks, in its own words"),
    paragraph(item.purpose),
    paragraph(item.reason),
    ...(sharing
      ? [
          node("h3", "", "Who it would share with, in its own words"),
          paragraph(sharing),
        ]
      : []),
  );
  const content = node(
    "article",
    "review",
    ...(pending
      ? []
      : [
          node(
            "p",
            `state ${status}`,
            status === "replaced"
              ? "Replaced by a later approval"
              : outcomes[status],
          ),
        ]),
    heading(pending ? question(item, held) : capital(subjectOf(item))),
    reason,
    section(
      pending ? "If you approve" : "What it covers",
      facts(
        ...(pending ? [] : [["For", subject.address]]),
        ["On", item.target],
        ...permissions.map(({ action, title, effect }) => [
          permissions.length === 1 ? "It can" : title,
          effect,
          ...(existing.has(action)
            ? [node("span", "tag", "already permitted")]
            : []),
          exact(action),
        ]),
        ...(sharing ? [["Delegation", sharingTerms(state, item)]] : []),
        ["Lasts", lifetime(state, subject.id)],
        ...(item.package
          ? [["Package", item.package.name + "@" + item.package.version]]
          : []),
      ),
    ),
    expander(
      "Details",
      [
        facts(
          ["Requested by", subject.address, exact(subject.id)],
          ...(item.package ? [["Build", exact(item.package.build)]] : []),
          ["Target", item.target, exact(role.target)],
          ["Role", role.name, ` · v${role.revision}`],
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
      ],
      { open },
    ),
  );
  if (!pending) return pane(content);
  if (!state.approvalGrant)
    return pane(content, [
      paragraph("Decisions are disabled on this connection."),
      button("Manage approvals", manage, "primary"),
    ]);
  // Access it holds anyway cannot be approved without the sharing.
  const both = sharing && !held;
  return pane(content, [
    node(
      "div",
      `actions${both ? " three" : ""}`,
      decision("deny", "Deny", "close", decide),
      ...(both
        ? [decision("unshared", "Approve without sharing", "check", decide)]
        : []),
      decision(
        "approve",
        both ? "Approve and share" : "Approve",
        "check",
        decide,
        "primary",
      ),
    ),
  ]);
}

// Anchor the decision to one request ID. Keep each tab's selection across
// refreshes, and never advance to another pending request after a decision.
function requestPanel(send, message, manage, wanted) {
  const tabs = node("div", "filters");
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "Request status");
  const rows = node("div", "rows");
  rows.id = "request-list";
  rows.setAttribute("role", "tabpanel");
  const list = node("aside", "queue", tabs, rows);
  list.setAttribute("aria-label", "Access requests");
  const detail = node("div", "detail");
  const element = node("section", "requests", list, detail);
  const selected = { pending: wanted };
  let tab = "pending",
    state,
    current,
    renderedPolicy,
    renderedGrant;
  const filters = {};
  for (const name of ["pending", "history"]) {
    const filter = button("", () => switchTo(name));
    filter.id = name;
    filter.setAttribute("role", "tab");
    filter.setAttribute("aria-controls", rows.id);
    tabs.append(filter);
    filters[name] = filter;
  }
  function switchTo(name) {
    tab = name;
    message.textContent = "";
    update(state, true);
    filters[tab].focus();
  }
  function decide(op) {
    if (
      tab === "pending" &&
      current?.status === "pending" &&
      state.approvalGrant &&
      (op !== "unshared" || (current.sharing && !holds(state, current)))
    )
      send(op === "deny" ? op : "approve", {
        id: current.id,
        authority: state.approvalGrant,
        delegable: op === "approve" && !!current.sharing,
      });
  }
  function show(item, refresh = false) {
    const retain =
      refresh &&
      current &&
      current.id === item?.id &&
      current.status === item.status;
    if (!refresh) message.textContent = "";
    current = item;
    selected[tab] = item?.id;
    for (const row of rows.children) {
      const active = row.dataset.id === item?.id;
      row.setAttribute("aria-current", String(active));
      row.tabIndex = active || (!item && row === rows.firstChild) ? 0 : -1;
      if (active && (!retain || !detail.matches(":focus-within"))) {
        row.focus({ preventScroll: true });
        row.scrollIntoView({ block: "nearest" });
      }
    }
    if (!item) {
      const history = tab === "history";
      const available = state[tab].length > 0;
      detail.replaceChildren(
        node(
          "div",
          "empty",
          heading(
            available
              ? "Select a request"
              : history
                ? "No request history"
                : "No pending requests",
          ),
          paragraph(
            available
              ? "Choose a request from the list to review its permissions."
              : history
                ? state.remote
                  ? "Server decisions for this login will appear here."
                  : "Decisions from this tab will appear here."
                : "When an application requests access, its reasons and the permissions it needs will appear here.",
          ),
        ),
      );
      filters[tab].focus({ preventScroll: true });
      return;
    }
    if (
      retain &&
      state.policyVersion === renderedPolicy &&
      renderedGrant === state.approvalGrant
    )
      return;
    renderedGrant = state.approvalGrant;
    const offset = retain ? detail.querySelector(".scroll").scrollTop : 0;
    const open =
      retain && !!detail.querySelector('.toggle[aria-expanded="true"]');
    renderedPolicy = state.policyVersion;
    detail.replaceChildren(
      ...requestDetails(state, item, decide, manage, open),
    );
    detail.classList.toggle("still", retain);
    detail.querySelector(".scroll").scrollTop = offset;
  }
  function rowFor(item) {
    const element = button("", () => show(item), "request");
    element.dataset.id = item.id;
    element.append(
      ...row(
        item.subject.address,
        [summary(item)],
        stamp(item.decided ?? item.requested, {
          hour: "2-digit",
          minute: "2-digit",
        }),
      ),
    );
    if (tab === "history")
      element.append(
        node("span", `outcome ${item.status}`, outcomes[item.status]),
      );
    return element;
  }
  function update(next, entering = !state) {
    const scroll = entering ? 0 : rows.scrollTop;
    state = next;
    for (const [name, filter] of Object.entries(filters))
      filter.replaceChildren(
        `${capital(name)} `,
        node("span", "count", String(state[name].length)),
      );
    for (const filter of tabs.children) {
      filter.setAttribute("aria-selected", String(filter.id === tab));
      filter.tabIndex = filter.id === tab ? 0 : -1;
    }
    rows.setAttribute("aria-labelledby", tab);
    const items = state[tab];
    rows.replaceChildren(...items.map(rowFor));
    rows.scrollTop = scroll;
    const remembered = items.find((r) => r.id === selected[tab]);
    // If the wanted one has been decided, another must not take its place.
    const first = (entering && !wanted) || tab === "history";
    wanted = undefined;
    show(remembered ?? (first ? items[0] : undefined), true);
  }
  function key(event) {
    const letter = event.key.toLowerCase();
    const op = Object.keys(decisions).find((d) => decisions[d] === letter);
    if (op) {
      event.preventDefault();
      if (!event.repeat) decide(op);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const items = state[tab];
      const offset = event.key === "ArrowDown" ? 1 : -1;
      const next = current
        ? items[items.indexOf(current) + offset]
        : items.at(offset === 1 ? 0 : -1);
      if (next) show(next);
    } else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      if (!event.repeat) switchTo(tab === "pending" ? "history" : "pending");
    }
  }
  return { element, key, update };
}

// Give one actor another role, or take one away.
function assignments(state, send, selected) {
  const retired = state.assignments.filter((b) => b.retired && b.managed);
  if (!state.actors.length && !retired.length)
    return node(
      "section",
      "empty",
      heading("No eligible actors"),
      paragraph(
        state.remote
          ? "Start a chat to assign a role to its server agent."
          : "Open an application to assign a role.",
      ),
    );
  const held = (actor) =>
    state.assignments.filter((b) => b.subject === actor.id && !b.retired);

  function grant(actor, b) {
    const role = grantedRole(state, b);
    const target = targetOf(state, role);
    const kind = kindOf(b);
    const { pinned, delegation } = b;
    const narrowed = pinned?.actions.some((a) => !role.actions.includes(a));
    return expander(
      [
        node("strong", "", role.name),
        node("span", "on", target.address),
        ...(kind ? [node("span", "tag", kind)] : []),
      ],
      [
        role.actions.length
          ? effects(permissionsOf(state, role))
          : paragraph("No effective actions."),
        ...(narrowed
          ? [paragraph("Pinned actions · " + pinned.actions.join(", "))]
          : []),
        paragraph(
          delegation
            ? `Delegated by ${delegation.issuedBy} from ${delegation.parent}. Only this actor registration can use it.`
            : lifetime(state, actor.id),
        ),
        node(
          "div",
          "row",
          exact(`Grant ${b.id} · revision ${role.revision} · ${target.id}`),
          ...(b.managed
            ? [
                button(
                  "Revoke role",
                  () => send("revoke", { binding: b.id }),
                  "danger",
                ),
              ]
            : []),
        ),
      ],
      { style: "grant" },
    );
  }

  function show(actor) {
    selected.actor = actor.id;
    if (actor.binding) {
      const { binding } = actor;
      return pane(
        node(
          "article",
          "review",
          node("p", "state expired", "Retired actor"),
          heading(grantedRole(state, binding).name),
          paragraph(
            "The actor is gone. Other actors still use access that it shared.",
            "lead",
          ),
          facts(
            ["Grant", exact(binding.id)],
            ["Former subject", exact(binding.subject)],
          ),
        ),
        [
          node("span"),
          button(
            "Revoke branch",
            () => send("revoke", { binding: binding.id }),
            "danger",
          ),
        ],
      );
    }
    const current = held(actor);
    const role = choose(
      "Role",
      [{ id: "", name: "Choose a role…" }, ...state.roles],
      selected.role,
    );
    const inner = node("div", "inner");
    const preview = node("div", "fold", inner);
    reveal(preview);
    const { box, option, note } = delegationOption();
    const submit = button(
      "Assign role",
      () =>
        send("assign", {
          subject: actor.id,
          role: role.value,
          delegable: box.checked,
        }),
      "primary",
    );
    function render() {
      box.checked = false;
      box.onchange();
      selected.role = role.value;
      const chosen = state.roles.find((r) => r.id === role.value);
      const exists = current.some(
        (b) => !b.delegation && b.role === role.value,
      );
      submit.disabled = exists || !chosen;
      submit.textContent = exists ? "Already assigned" : "Assign role";
      option.classList.toggle("off", !chosen || exists);
      box.disabled = !chosen || exists;
      preview.dataset.open = String(!!chosen);
      if (!chosen) return;
      const target = targetOf(state, chosen);
      inner.replaceChildren(
        ...(chosen.note ? [paragraph(chosen.note)] : []),
        effects(
          permissionsOf(state, chosen),
          permitted(state, chosen, actor.id),
        ),
        paragraph(lifetime(state, actor.id)),
        exact(`On ${target.address} · ${target.id} · v${chosen.revision}`),
      );
    }
    role.onchange = render;
    render();
    return [
      ...pane(
        node(
          "article",
          "review",
          heading(actor.address),
          exact(actor.id),
          section(
            "Roles it has",
            ...(current.length
              ? current.map((b) => grant(actor, b))
              : [paragraph("No roles on these targets.")]),
          ),
          section("Give it another role", role, preview),
        ),
      ),
      note,
      node("footer", "bar", option, submit),
    ];
  }
  const items = [
    ...state.actors,
    ...retired.map((binding) => ({
      id: binding.id,
      address: grantedRole(state, binding).name,
      binding,
    })),
  ];
  return browser({
    label: "Actors",
    items,
    first: items.find((a) => a.id === selected.actor) ?? items[0],
    line: (actor) =>
      row(actor.address, [
        actor.binding
          ? "Retired actor with active descendants"
          : plural(held(actor).length, "role"),
      ]),
    show,
  }).element;
}

function roles(state, send, assign, selected) {
  function editor() {
    const name = node("input");
    name.maxLength = 48;
    name.placeholder = state.remote
      ? "e.g. package-builder"
      : "e.g. progress-reporter";
    const note = node("input");
    note.maxLength = 500;
    note.placeholder = "When to grant this role";
    const target = choose("Target actor", state.targets);
    const actions = node("div", "stack");
    const create = button(
      "Create role",
      () =>
        send("create", {
          name: name.value.trim(),
          note: note.value.trim(),
          target: target.value,
          actions: [...actions.querySelectorAll("input:checked")].map(
            (e) => e.value,
          ),
        }),
      "primary",
    );
    function validate() {
      create.disabled =
        !name.value.trim() || !actions.querySelector("input:checked");
    }
    function change() {
      actions.replaceChildren();
      for (const item of state.targets.find((t) => t.id === target.value)
        .actions) {
        const input = node("input");
        input.type = "checkbox";
        input.value = item.action;
        input.onchange = validate;
        actions.append(
          node(
            "label",
            "permission",
            input,
            node(
              "span",
              "",
              node("strong", "", item.action),
              paragraph(item.effect),
            ),
          ),
        );
      }
      validate();
    }
    name.oninput = validate;
    target.onchange = change;
    change();
    return pane(
      node(
        "article",
        "review form",
        heading("New role"),
        field("Role name", name),
        paragraph(
          "Use letters, numbers, dots, underscores or hyphens. Start with a letter or number.",
          "hint",
        ),
        field("Description (optional)", note),
        field("Target actor", target),
        section("What it allows", actions),
      ),
      [
        paragraph("Actors can request it. Nobody has it until you assign it."),
        create,
      ],
    );
  }
  function show(role) {
    fresh.setAttribute("aria-pressed", String(!role));
    if (!role) return editor();
    const target = targetOf(state, role);
    const holders = state.assignments.filter(
      (b) => b.role === role.id && !b.retired,
    ).length;
    return pane(
      node(
        "article",
        "review",
        heading(role.name),
        ...(role.note ? [paragraph(role.note, "lead")] : []),
        section(
          `What it allows on ${target.address}`,
          effects(permissionsOf(state, role)),
        ),
        expander("Details", [
          facts(
            ["Target", target.address, exact(target.id)],
            ["Revision", String(role.revision)],
            ["Lasts", lifetime(state)],
          ),
        ]),
      ),
      [
        paragraph(
          holders ? `${plural(holders, "actor")} with this role.` : "Unused.",
        ),
        button("Assign to actor", () => assign(role.id), "primary"),
      ],
    );
  }
  const fresh = button("", () => list.select(), "new");
  fresh.append(iconSvg("write"), "New role");
  const list = browser({
    label: "Roles",
    before: [fresh],
    after: (state.unavailableRoles ?? []).map((name) =>
      paragraph(
        name + " is unavailable. Its name remains reserved.",
        "reserved",
      ),
    ),
    items: state.roles,
    first:
      state.roles.find((r) => r.name === selected.created) ?? state.roles[0],
    line: (role) => row(role.name, [targetOf(state, role).address]),
    show,
  });
  return list.element;
}

// A filter is only a way to find an issuance. Never send it as a selector
// for revocation. A later matching decision must be reviewed separately.
function approvals(state, send) {
  const { approvalRoot, approvalGrant, issued } = state;
  const authority = node(
    "section",
    "authority",
    node(
      "div",
      "row",
      node(
        "p",
        approvalGrant ? "state approved" : "state pending",
        approvalGrant ? "Approvals are on" : "Decisions are disabled",
      ),
      paragraph(
        approvalGrant
          ? "This connection can approve and deny requests."
          : "Nobody can decide requests on this connection.",
      ),
      approvalGrant
        ? button("Stop approvals here", () =>
            send("revoke-approval", { authority: approvalGrant }),
          )
        : button("Enable approvals", () => send("enable-approval"), "primary"),
    ),
    ...(approvalRoot
      ? [
          expander("Details", [
            facts(
              ...(approvalGrant
                ? [["This connection", exact(approvalGrant)]]
                : []),
              ["Approval branch", exact(approvalRoot)],
            ),
            paragraph(
              "Stopping decisions leaves existing grants in place. Operators can still manage assignments directly.",
            ),
            node(
              "div",
              "row",
              paragraph(
                state.remote
                  ? "Revoking the branch stops decisions across this login and stays disabled on restart."
                  : "Revoking the branch stops decisions in this tab and on future loads of this profile.",
              ),
              button(
                "Revoke approval branch",
                () => send("revoke-approval", { authority: approvalRoot }),
                "danger",
              ),
            ),
          ]),
        ]
      : []),
  );

  function show(record) {
    if (!record)
      return [
        node(
          "div",
          "empty",
          heading(issued.length ? "No matching grants" : "Nothing issued yet"),
          paragraph(
            issued.length
              ? "Change the filter to see other grants."
              : "Every request you approve appears here, so you can withdraw it later.",
          ),
        ),
      ];
    const affected = impact(state, record).affected.map(
      ({ id, name, remaining }) =>
        node(
          "div",
          "effect",
          node("strong", "", name),
          exact(id),
          ...(remaining.length
            ? [
                paragraph(
                  "Also permitted by other grants · " + remaining.join(", "),
                ),
              ]
            : []),
        ),
    );
    return pane(
      node(
        "article",
        "review",
        heading(`${record.subject.address} as ${record.role}`),
        paragraph(
          `Approved ${new Date(record.issuedAt).toLocaleString()} by ${record.approver.address}`,
          "lead",
        ),
        section(
          `What it allows on ${record.target}`,
          effects(record.permissions),
        ),
        ...(affected.length
          ? [section("Withdrawing it ends access for", ...affected)]
          : []),
        expander("Details", [
          facts(
            [
              "Issued",
              exact("Grant " + record.id + (record.saved ? " · saved" : "")),
            ],
            ["Request", exact(record.request), `Revision ${record.revision}`],
            ["Recipient", record.subject.address, exact(record.subject.id)],
            ["Resource", exact(record.resource)],
            ["Approver", record.approver.address, exact(record.approver.id)],
            ["Approval grant", exact(record.authority)],
            ["Branch", exact(record.ancestors.join(" → "))],
            [
              "Delegation",
              record.delegable ? "Allowed at issuance" : "Not allowed",
            ],
          ),
        ]),
      ),
      [
        paragraph(
          "Independent grants still apply. Accepted work may continue.",
        ),
        button(
          "Withdraw grant",
          () => send("revoke-issued", { issued: record.id }),
          "danger",
        ),
      ],
    );
  }

  const { grants, people } = choices(issued);
  const menu = (label, values) =>
    choose(label, [
      { id: "", name: "All" },
      ...Array.from(values, ([id, name]) => ({ id, name })),
    ]);
  const filter = menu("Approval grant or branch", grants);
  const person = menu("Approver", people);
  const start = node("input"),
    end = node("input");
  start.type = end.type = "datetime-local";
  const search = expander(
    "Filter",
    [
      field("Approval grant or branch", filter),
      field("Approver", person),
      field("Issued from", start),
      field("Issued before", end),
    ],
    { style: "search" },
  );
  const results = node("div", "results");
  function render() {
    const items = matching(issued, {
      grant: filter.value,
      person: person.value,
      from: start.value,
      before: end.value,
    });
    const { element } = browser({
      label: "Issued access",
      before: [
        node(
          "h3",
          "",
          "Issued access ",
          node("span", "count", String(items.length)),
        ),
        ...(issued.length ? [search] : []),
      ],
      items,
      first: items[0],
      line: (record) =>
        row(record.subject.address, [
          `${record.role} · ${impact(state, record).status}`,
        ]),
      show,
    });
    results.replaceChildren(element);
  }
  filter.onchange = person.onchange = start.onchange = end.onchange = render;
  render();
  return node("div", "columns", authority, results);
}

/** The page's own Access control. `post` asks the Access Control actor. */
export function accessCenter(post) {
  const host = node("div");
  // Shadow DOM scopes layout and styles. Authority rests on the private
  // MessagePort, never on a DOM selector or an actor-supplied action name.
  const root = host.attachShadow({ mode: "open" });
  /** The plain or the neon look, like the rest of AOS. */
  function look({ neon }) {
    host.dataset.look = neon ? "neon" : "plain";
    for (const [name, value] of Object.entries(properties(colorsOf(neon))))
      host.style.setProperty(name, value);
  }
  look({ neon: false });
  const css = node("link");
  css.rel = "stylesheet";
  css.href = "/access-center.css";
  const tabs = node("nav");
  tabs.setAttribute("aria-label", "Sections");
  const scopes = node("div", "context");
  scopes.setAttribute("role", "group");
  scopes.setAttribute("aria-label", "Authorization host");
  const body = node("main");
  const message = node("p", "message");
  message.setAttribute("role", "status");
  const close = button(iconSvg("close"), () => dialog.close(), "close");
  close.setAttribute("aria-label", "Close access control");
  const dialog = node(
    "dialog",
    "",
    node(
      "header",
      "",
      node("h1", "", iconSvg("shield"), "Access control"),
      scopes,
      close,
      tabs,
    ),
    body,
    message,
  );
  dialog.setAttribute("aria-label", "Access control");
  dialog.onkeydown = (event) => {
    event.stopPropagation();
    if (
      !dialog.open ||
      busy ||
      tab !== "Requests" ||
      !event.isTrusted ||
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.target.closest("input, textarea, select, [contenteditable]")
    )
      return;
    requests?.key(event);
  };
  root.append(css, dialog);
  document.body.append(host);

  const selected = {};
  const local = "/local";
  let scope = local,
    counts = { [local]: 0 };
  function renderScopes() {
    scopes.replaceChildren();
    if (Object.keys(counts).length === 1) return;
    for (const [address, n] of Object.entries(counts)) {
      const option = button(hosts[address]?.name ?? address, () => {
        if (busy || scope === address) return;
        scope = address;
        select("Requests");
      });
      if (n) option.append(node("span", "badge", String(n)));
      option.setAttribute("aria-pressed", String(address === scope));
      option.disabled = !!busy;
      option.title = hosts[address]?.about ?? address;
      scopes.append(option);
    }
  }
  const revisions = new Map();
  let tab = "Requests",
    wanted,
    state,
    requests,
    busy;
  function send(op, details = {}) {
    if (busy) return;
    busy = op;
    if (op === "create") selected.created = details.name;
    // The next actor starts with an empty choice.
    if (op === "assign") selected.role = undefined;
    for (const button of dialog.querySelectorAll("nav button, .context button"))
      button.disabled = true;
    body.inert = op !== "read";
    post({
      scope,
      op,
      policyVersion: state?.policyVersion,
      ...details,
    });
  }
  function select(name) {
    if (busy) return;
    tab = name;
    requests = undefined;
    body.replaceChildren();
    renderScopes();
    message.textContent = "";
    send("read");
  }
  /** `request` is the one to start with. Otherwise it is the first. */
  function open(_user, request) {
    if (!busy) {
      scope = request?.scope ?? waitingScope(counts, scope);
      wanted = request?.id;
    }
    if (!dialog.open) dialog.showModal();
    select("Requests");
  }
  function count(n) {
    tabs.firstChild?.replaceChildren(
      "Requests",
      ...(n ? [node("span", "badge", String(n))] : []),
    );
  }
  function receive(data) {
    if (data.count !== undefined) {
      revisions.set(data.changed, data.version);
      counts = data.counts;
      renderScopes();
      count(counts[scope]);
      // Incoming requests must not displace a decision under the pointer.
      if (data.changed === scope && dialog.open && tab === "Requests" && !busy)
        send("read");
      return;
    }
    state = data.state;
    const op = busy;
    busy = undefined;
    renderScopes();
    body.inert = false;
    message.textContent = data.error || feedback[op] || "";
    message.classList.toggle("error", !!data.error);
    // Each message appears anew, also when it says the same.
    message.replaceWith(message);
    tabs.replaceChildren(
      ...["Requests", "Assignments", "Roles", "Approvals"].map((name) =>
        button(name, () => select(name), tab === name ? "selected" : ""),
      ),
    );
    if (!state) {
      requests = undefined;
      body.replaceChildren(button("Refresh", () => select(tab)));
      return;
    }
    count(state.pending.length);
    if (!dialog.open) return;
    if (
      op === "create" &&
      data.error &&
      tab === "Roles" &&
      !/Policy changed/.test(data.error)
    ) {
      if (/role revision conflict/.test(data.error))
        message.textContent = "This name is in use. Choose another role name.";
      return;
    }
    if (tab === "Requests") {
      if (!requests) {
        const manage = () => select("Approvals");
        requests = requestPanel(send, message, manage, wanted);
        wanted = undefined;
        body.replaceChildren(requests.element);
      }
      requests.update(state);
      // A newer change can arrive while a read or a decision is in flight.
      // Refresh only if that notification wasn't covered by the response.
      if (state.version < revisions.get(scope)) send("read");
      return;
    }
    body.replaceChildren(
      tab === "Roles"
        ? roles(
            state,
            send,
            (id) => {
              selected.role = id;
              select("Assignments");
            },
            selected,
          )
        : tab === "Approvals"
          ? approvals(state, send)
          : assignments(state, send, selected),
    );
  }
  return {
    receive,
    open,
    look,
    close() {
      dialog.close();
      host.remove();
    },
  };
}
