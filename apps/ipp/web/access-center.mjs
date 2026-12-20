import { palette } from "./cyber-glass.mjs";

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

function shield() {
  const ns = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(ns, "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute(
    "d",
    "M12 3Q8 6 3.5 6V10Q3.5 17 12 21Q20.5 17 20.5 10V6Q16 6 12 3Z M12 9a1.5 1.5 0 1 0 0 3a1.5 1.5 0 1 0 0-3 M12 12v3",
  );
  icon.append(path);
  return icon;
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
const subtitle = (text) => node("p", "eyebrow", text);
const paragraph = (text) => node("p", "", text);
const heading = (text) => node("h2", "", text);

function identity(actor) {
  return node(
    "div",
    "identity",
    node("strong", "", actor.address),
    node("code", "", actor.id),
  );
}

function delegationOption() {
  const box = node("input", "delegable");
  box.type = "checkbox";
  box.setAttribute("aria-label", "Allow delegation");
  return node(
    "label",
    "permission",
    box,
    node(
      "span",
      "",
      node("strong", "", "Allow delegation"),
      paragraph(
        "This actor can share these actions with other eligible actors. Their access can outlive this actor. Revoke the parent grant to end the whole branch. Delegation rights are not restored on restart.",
      ),
    ),
  );
}

function grantedRole(state, binding) {
  const role =
    binding.pinned ??
    state.roles.find(
      (r) => r.id === binding.role && r.revision === binding.roleRevision,
    );
  return { ...role, actions: binding.effectiveActions ?? [] };
}

function permitted(state, role, subject) {
  return new Set(
    state.assignments
      .filter(
        (b) =>
          !b.retired &&
          b.subject === subject &&
          (b.role !== role.id || b.delegation),
      )
      .map((b) => grantedRole(state, b))
      .filter((r) => r.target === role.target)
      .flatMap((r) => r.actions),
  );
}

function lifetime(state, subject) {
  if (!state.remote)
    return "Reusable on this build after restart. Revoking stops future calls. Accepted work may continue.";
  if (!subject)
    return "Grants can be restored for the same conversation and provider build. New chats and copies start with separate permissions.";
  if (state.actors.some((a) => a.id === subject && a.restorable))
    return "Restored when this conversation resumes on the same provider build. Revoking stops future calls. Accepted work may continue.";
  return "Applies across tabs until revoked, the actor ends or this login expires. Accepted work may continue.";
}

function implications(state, role, subject, binding) {
  const target = state.targets.find((item) => item.id === role.target);
  const existing = permitted(state, role, subject);
  const panel = node(
    "section",
    "policy",
    subtitle(`Role definition · revision ${role.revision}`),
    heading(role.name),
  );
  if (role.note) panel.append(paragraph(role.note));
  panel.append(subtitle("Only this target"), identity(target));
  if (binding) {
    if (binding.pinned)
      panel.append(
        paragraph("Pinned actions · " + binding.pinned.actions.join(", ")),
      );
    panel.append(
      subtitle(
        role.actions.length ? "Effective actions" : "No effective actions",
      ),
    );
  }
  for (const action of role.actions) {
    const { effect } = target.actions.find((a) => a.action === action);
    panel.append(
      node(
        "div",
        "effect",
        node("strong", "", action),
        existing.has(action) ? " · already permitted" : "",
        paragraph(effect),
      ),
    );
  }
  if (binding)
    panel.append(
      paragraph(
        "Grant " + binding.id + (binding.delegable ? " · May delegate" : ""),
      ),
    );
  if (binding?.delegation) {
    panel.append(
      paragraph(
        "Delegated by " +
          binding.delegation.issuedBy +
          " from " +
          binding.delegation.parent +
          ". Only this actor registration can use it.",
      ),
    );
  } else panel.append(paragraph(lifetime(state, subject)));
  return panel;
}

const outcomes = {
  approved: "Approved",
  denied: "Denied",
  expired: "Expired",
  revoked: "Revoked",
};

function decision(label, icon, decide) {
  const command = button("", () => decide(label.toLowerCase()), "command");
  command.setAttribute("aria-label", label);
  command.setAttribute("aria-keyshortcuts", label[0]);
  command.append(
    node("span", "symbol", icon),
    node("u", "", label[0]),
    label.slice(1),
  );
  return command;
}

function requestDetails(state, item, decide) {
  const { role, subject, status } = item;
  const pending = status === "pending";
  const permission =
    item.permissions.length === 1
      ? item.permissions[0].title
      : `Grant ${item.permissions.length} permissions`;
  const title = pending
    ? item.permissions.length === 1
      ? `Allow ${subject.address} to ${permission[0].toLowerCase()}${permission.slice(1)}?`
      : `${permission} to ${subject.address}?`
    : `${outcomes[status]} · ${role.name}`;
  const content = node("article", "review", heading(title));
  const existing = pending ? permitted(state, role, subject.id) : new Set();
  for (const { action, effect } of item.permissions) {
    content.append(
      node("p", "impact", effect),
      node(
        "code",
        "action",
        action,
        existing.has(action) ? " · already permitted" : "",
      ),
    );
  }
  content.append(node("p", "scope", lifetime(state, subject.id)));
  const statement = node(
    "section",
    "statement",
    node("h3", "", "Actor’s reason"),
    paragraph(item.purpose),
    paragraph(item.reason),
  );
  const facts = node("dl", "facts");
  const add = (label, ...values) =>
    facts.append(node("dt", "", label), node("dd", "", ...values));
  add("Requested by", subject.address, node("code", "", subject.id));
  if (item.package)
    add(
      "Package",
      item.package.name + "@" + item.package.version,
      node("code", "", item.package.build),
    );
  add("Target", item.target, node("code", "", role.target));
  add("Role", role.name, ` · v${role.revision}`);
  if (role.note) add("Description", role.note);
  add("Requested", new Date(item.requested).toLocaleString());
  if (!pending) {
    add(
      status === "revoked" ? "Approved" : outcomes[status],
      new Date(item.decided).toLocaleString(),
    );
  }
  content.append(statement, facts);
  if (item.approval)
    add(
      "Issued grant",
      item.approval.id,
      node("code", "", "Approved by " + item.approval.approver.address),
    );
  if (pending && !state.approvalGrant) {
    content.append(
      paragraph(
        "Decisions are disabled. Manage approval authority under Approvals.",
      ),
    );
  } else if (pending) {
    content.append(
      delegationOption(),
      node(
        "div",
        "actions",
        decision("Deny", "×", decide),
        decision("Approve", "✓", decide),
      ),
    );
  }
  return content;
}

// Anchor the decision to one request ID. Keep each tab's selection across
// refreshes, and never advance to another pending request after a decision.
function requestPanel(send, message) {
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
  const selected = {};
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
      state.approvalGrant
    )
      send(op, {
        id: current.id,
        authority: state.approvalGrant,
        delegable:
          op === "approve" && detail.querySelector(".delegable").checked,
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
    const offset = retain ? detail.scrollTop : 0;
    renderedPolicy = state.policyVersion;
    detail.replaceChildren(requestDetails(state, item, decide));
    detail.scrollTop = offset;
  }
  function rowFor(item) {
    const time = new Date(item.decided ?? item.requested);
    const stamp = node(
      "time",
      "",
      time.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
    );
    stamp.dateTime = time.toISOString();
    const row = button("", () => show(item), "request");
    row.dataset.id = item.id;
    row.append(
      node("strong", "", item.subject.address),
      stamp,
      node(
        "span",
        "permission-list",
        item.permissions.map((p) => p.title).join(" · "),
      ),
    );
    if (tab === "history")
      row.append(node("span", `outcome ${item.status}`, outcomes[item.status]));
    return row;
  }
  function update(next, entering = !state) {
    const scroll = entering ? 0 : rows.scrollTop;
    state = next;
    filters.pending.textContent = `Pending ${state.pending.length}`;
    filters.history.textContent = `History ${state.history.length}`;
    for (const filter of tabs.children) {
      filter.setAttribute("aria-selected", String(filter.id === tab));
      filter.tabIndex = filter.id === tab ? 0 : -1;
    }
    rows.setAttribute("aria-labelledby", tab);
    const items = state[tab];
    rows.replaceChildren(...items.map(rowFor));
    rows.scrollTop = scroll;
    const remembered = items.find((r) => r.id === selected[tab]);
    show(
      remembered ?? (entering || tab === "history" ? items[0] : undefined),
      true,
    );
  }
  function key(event) {
    const letter = event.key.toLowerCase();
    if (letter === "a" || letter === "d") {
      event.preventDefault();
      if (!event.repeat) decide(letter === "a" ? "approve" : "deny");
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

function roles(state, send, assign) {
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
  const editor = node(
    "section",
    "stack",
    heading("New role"),
    field("Role name", name),
    paragraph(
      "Use letters, numbers, dots, underscores or hyphens. Start with a letter or number.",
    ),
    field("Description (optional)", note),
    field("Target actor", target),
    subtitle("Permissions"),
    actions,
    paragraph(
      "Creating a role makes it available for requests. Assign it separately to grant access.",
    ),
    create,
  );
  const list = node("section", "stack", heading("Available roles"));
  for (const name of state.unavailableRoles ?? [])
    list.append(
      paragraph(name + " is unavailable. Its name remains reserved."),
    );
  for (const r of state.roles) {
    list.append(
      node(
        "details",
        "",
        node("summary", "", r.name),
        implications(state, r),
        button("Assign to actor", () => assign(r.id)),
      ),
    );
  }
  return node("div", "columns", editor, list);
}

function assignments(state, send, selected) {
  if (!state.actors.length)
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
  const actor = choose("Actor", state.actors, selected.actor);
  const role = choose("Role", state.roles, selected.role);
  const preview = node("div");
  const list = node("section", "stack");
  const delegation = delegationOption();
  const allow = delegation.querySelector("input");
  const submit = button(
    "Assign role",
    () =>
      send("assign", {
        subject: actor.value,
        role: role.value,
        delegable: allow.checked,
      }),
    "primary",
  );
  function render() {
    allow.checked = false;
    selected.actor = actor.value;
    selected.role = role.value;
    const person = state.actors.find((a) => a.id === actor.value);
    const chosen = state.roles.find((r) => r.id === role.value);
    const current = state.assignments.filter((b) => b.subject === actor.value);
    const exists = current.some((b) => !b.delegation && b.role === role.value);
    submit.disabled = exists || !chosen || !person;
    submit.textContent = exists ? "Already assigned" : "Assign role";
    preview.replaceChildren();
    if (chosen) preview.append(implications(state, chosen, actor.value));
    delegation.hidden = !chosen || exists;
    list.replaceChildren(subtitle("Current roles"), identity(person));
    if (!current.length) list.append(paragraph("No roles on these targets."));
    for (const b of current) {
      const r = grantedRole(state, b);
      const row = node(
        "details",
        "",
        node(
          "summary",
          "",
          r.name +
            (b.delegation
              ? " · delegated"
              : b.delegable
                ? " · may delegate"
                : b.managed
                  ? ""
                  : " · launch grant"),
        ),
        implications(state, r, actor.value, b),
      );
      if (b.managed)
        row.append(
          button(
            "Revoke role",
            () => send("revoke", { binding: b.id }),
            "danger",
          ),
        );
      list.append(row);
    }
    const retired = state.assignments.filter((b) => b.retired && b.managed);
    if (retired.length)
      list.append(subtitle("Retired actors with active descendants"));
    for (const b of retired)
      list.append(
        node(
          "details",
          "",
          node("summary", "", grantedRole(state, b).name + " · " + b.id),
          paragraph("Former subject " + b.subject),
          button(
            "Revoke branch",
            () => send("revoke", { binding: b.id }),
            "danger",
          ),
        ),
      );
  }
  actor.onchange = role.onchange = render;
  render();
  return node(
    "div",
    "columns",
    node(
      "section",
      "stack",
      heading("Assign access"),
      field("Actor", actor),
      field("Role", role),
      preview,
      delegation,
      submit,
    ),
    list,
  );
}

// A filter is only a way to find an issuance. Never send it as a selector
// for revocation. A later matching decision must be reviewed separately.
function approvals(state, send) {
  const { approvalRoot, approvalGrant, issued, assignments } = state;
  const authority = node(
    "section",
    "stack",
    heading("Approval authority"),
    paragraph(
      "Stopping decisions leaves existing grants in place. Operators can still manage assignments directly.",
    ),
  );
  if (approvalGrant) {
    authority.append(
      subtitle("This connection"),
      node("code", "", approvalGrant),
      button(
        "Stop approvals here",
        () => send("revoke-approval", { authority: approvalGrant }),
        "danger",
      ),
    );
  } else {
    authority.append(
      paragraph("Decisions are disabled."),
      button("Enable approvals", () => send("enable-approval"), "primary"),
    );
  }
  if (approvalRoot) {
    authority.append(
      subtitle("Approval branch"),
      node("code", "", approvalRoot),
      paragraph(
        state.remote
          ? "Stops decisions across this login and stays disabled on restart."
          : "Stops decisions in this tab and on future loads of this profile.",
      ),
      button(
        "Revoke approval branch",
        () => send("revoke-approval", { authority: approvalRoot }),
        "danger",
      ),
    );
  }
  const filters = new Map();
  const people = new Map();
  for (const grant of issued) {
    filters.set(grant.authority, "Grant · " + grant.authority);
    for (const root of grant.ancestors) filters.set(root, "Branch · " + root);
    people.set(
      grant.approver.id,
      grant.approver.address + " · " + grant.approver.id,
    );
  }
  const menu = (label, values) =>
    choose(label, [
      { id: "", name: "All" },
      ...Array.from(values, ([id, name]) => ({ id, name })),
    ]);
  const filter = menu("Approval grant or branch", filters);
  const person = menu("Approver", people);
  const start = node("input"),
    end = node("input");
  start.type = end.type = "datetime-local";
  const list = node("section", "stack");
  const results = node(
    "section",
    "stack",
    heading("Issued access"),
    paragraph(
      "Withdraw one grant and its delegated access. Independent grants still apply. Accepted work may continue.",
    ),
    field("Approval grant or branch", filter),
    field("Approver", person),
    field("Issued from", start),
    field("Issued before", end),
    list,
  );

  function row(record) {
    const roots = assignments.filter((b) => b.issued === record.id);
    const branch = new Set(roots.map((b) => b.id));
    const descendants = [];
    for (const id of branch) {
      for (const child of assignments.filter(
        (b) => b.delegation?.parent === id,
      )) {
        branch.add(child.id);
        descendants.push(child);
      }
    }
    const status = roots.some((b) => !b.retired)
      ? "active"
      : descendants.length
        ? "delegated"
        : "saved only";
    const details = node(
      "details",
      "",
      node(
        "summary",
        "",
        record.role + " · " + record.subject.address + " · " + status,
      ),
      subtitle("Issued " + new Date(record.issuedAt).toLocaleString()),
      paragraph("Grant " + record.id + (record.saved ? " · saved" : "")),
      paragraph("Request " + record.request + " · revision " + record.revision),
      subtitle("Approver"),
      identity(record.approver),
      paragraph("Approval grant " + record.authority),
      paragraph("Branch " + record.ancestors.join(" → ")),
      subtitle("Original recipient"),
      identity(record.subject),
      subtitle("Approved access"),
      paragraph(record.target + " · " + record.resource),
      paragraph(
        record.delegable ? "Delegation allowed at issuance" : "No delegation",
      ),
      ...record.permissions.map((p) =>
        node(
          "div",
          "effect",
          node("strong", "", p.action),
          paragraph(p.effect),
        ),
      ),
    );
    if (roots.length) details.append(subtitle("Affected assignments"));
    for (const b of [...roots, ...descendants]) {
      const actor = state.actors.find((a) => a.id === b.subject);
      const role = grantedRole(state, b);
      const overlap = new Set(
        assignments
          .filter(
            (a) => a.subject === b.subject && !a.retired && !branch.has(a.id),
          )
          .map((a) => grantedRole(state, a))
          .filter((r) => r.target === role.target)
          .flatMap((r) => r.actions),
      );
      const remaining = role.actions.filter((a) => overlap.has(a));
      details.append(
        paragraph(
          (actor?.address ?? b.subject) +
            (b.delegation ? " · delegated" : "") +
            (b.retired ? " · retired" : "") +
            " · " +
            b.id,
        ),
      );
      if (remaining.length)
        details.append(
          paragraph("Also permitted by other grants · " + remaining.join(", ")),
        );
    }
    details.append(
      button(
        "Withdraw grant",
        () => send("revoke-issued", { issued: record.id }),
        "danger",
      ),
    );
    return details;
  }
  function render() {
    const matches = issued.filter(
      (g) =>
        (!filter.value ||
          g.authority === filter.value ||
          g.ancestors.includes(filter.value)) &&
        (!person.value || g.approver.id === person.value) &&
        (!start.value || g.issuedAt >= Date.parse(start.value)) &&
        (!end.value || g.issuedAt < Date.parse(end.value)),
    );
    list.replaceChildren(
      ...matches.sort((a, b) => b.issuedAt - a.issuedAt).map(row),
    );
    if (!matches.length) list.append(paragraph("No matching grants."));
  }
  filter.onchange = person.onchange = start.onchange = end.onchange = render;
  render();
  return node("div", "columns", authority, results);
}

export function accessCenter() {
  const { port1, port2 } = new MessageChannel();
  const host = node("div");
  // Shadow DOM scopes layout and styles. Authority rests on the private
  // MessagePort, never on a DOM selector or an actor-supplied action name.
  const root = host.attachShadow({ mode: "open" });
  for (const [name, value] of Object.entries(palette))
    host.style.setProperty(`--${name}`, value);
  const css = node("link");
  css.rel = "stylesheet";
  css.href = "/access-center.css";
  const tabs = node("nav");
  const scopes = node("div", "context");
  scopes.setAttribute("role", "group");
  scopes.setAttribute("aria-label", "Authorization host");
  const body = node("main");
  const message = node("p", "message");
  message.setAttribute("role", "status");
  const close = button("×", () => dialog.close(), "close");
  close.setAttribute("aria-label", "Close access control");
  const dialog = node(
    "dialog",
    "",
    node(
      "header",
      "",
      node("h1", "", shield(), "Access control"),
      tabs,
      scopes,
      close,
    ),
    message,
    body,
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
    if (Object.keys(counts).length === 1) {
      scopes.append("AOS · This tab");
      return;
    }
    for (const [address, n] of Object.entries(counts)) {
      const option = button(address + (n ? " · " + n : ""), () => {
        if (busy || scope === address) return;
        scope = address;
        select("Requests");
      });
      option.setAttribute("aria-pressed", String(address === scope));
      option.disabled = !!busy;
      option.title =
        address === local
          ? "Applications in this tab"
          : "Server actors for this login";
      scopes.append(option);
    }
  }
  const revisions = new Map();
  let tab = "Requests",
    state,
    requests,
    busy;
  const feedback = {
    create: "Role created. Choose Assignments to grant it.",
    assign: "Role assigned.",
    revoke: "Assignment revoked.",
    "revoke-approval":
      "Approval authority revoked. Existing grants remain in place.",
    "enable-approval": "New approval authority granted.",
    "revoke-issued": "Issued grant withdrawn.",
    approve: "Request approved.",
    deny: "Request denied.",
  };
  function send(op, details = {}) {
    if (busy) return;
    busy = op;
    for (const button of dialog.querySelectorAll("nav button, .context button"))
      button.disabled = true;
    body.inert = op !== "read";
    port1.postMessage({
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
  function open() {
    if (!busy && !counts[scope])
      scope = Object.keys(counts).find((key) => counts[key]) ?? scope;
    if (!dialog.open) dialog.showModal();
    select("Requests");
  }
  function count(n) {
    if (tabs.firstChild)
      tabs.firstChild.textContent = `Requests${tab !== "Requests" && n ? ` · ${n}` : ""}`;
  }
  port1.onmessage = ({ data }) => {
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
    tabs.replaceChildren(
      ...["Requests", "Roles", "Assignments", "Approvals"].map((name) =>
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
        requests = requestPanel(send, message);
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
        ? roles(state, send, (id) => {
            selected.role = id;
            select("Assignments");
          })
        : tab === "Approvals"
          ? approvals(state, send)
          : assignments(state, send, selected),
    );
    body.scrollTop = 0;
  };
  return {
    port: port2,
    open,
    close() {
      port1.close();
      dialog.close();
      host.remove();
    },
  };
}
