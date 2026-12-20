import { call } from "/bridge.mjs";
import { byId, button, confirmAction, message, node } from "/view.mjs";

const describe = ({ role, target }) => {
  if (role === "deploy") return "Deploy " + target;
  if (role === "recover") return "Recover";
  if (role === "build") return "Build";
  return (role === "edit" ? "Edit " : "Read ") + target.toUpperCase();
};

export function accessPanel() {
  const panel = byId("access-panel");
  const form = byId("issue-link");
  const deploy = byId("grant-deploy");
  const problem = byId("issue-error");
  const output = byId("link-url");
  const warning = byId("grant-warning");
  const list = byId("issued-links");
  const clear = () => {
    output.value = "";
    byId("private-link").hidden = true;
    problem.textContent = "";
  };
  byId("manage-access").onclick = () => panel.showModal();
  byId("close-access").onclick = () => panel.close();
  panel.onclose = clear;
  output.onclick = () => output.select();
  deploy.onchange = () => {
    warning.hidden = !deploy.value;
    warning.textContent =
      "This link can run native code on the development machine. Review the full release ID before sharing. " +
      deploy.value;
  };
  function row({ id, label, grants }) {
    const item = node("div", "", "link-row");
    const detail = node("div");
    detail.append(
      node("strong", label),
      node("div", grants.map(describe).join(" · ")),
    );
    const revoke = button("Revoke", () =>
      confirmAction(
        "Revoke this link?",
        "Disconnect " +
          label +
          " and cancel its pending Studio operations. Applied changes will remain.",
        "Revoke",
        async () => {
          clear();
          try {
            await call("access.revoke", { id });
          } catch (error) {
            problem.textContent = error.message;
          }
        },
      ),
    );
    item.append(detail, revoke);
    return item;
  }
  form.onsubmit = async (event) => {
    event.preventDefault();
    clear();
    const grants = [];
    function add(role, target = "installation") {
      grants.push({ role, target, revision: 1 });
    }
    for (const project of ["aos", "ipp"]) {
      const mode = byId("grant-" + project).value;
      if (mode) add("read", project);
      if (mode === "edit") add("edit", project);
    }
    for (const role of ["build", "recover"])
      if (byId("grant-" + role).checked) add(role);
    if (deploy.value) add("deploy", deploy.value);
    const label = byId("link-name").value.trim();
    if (!grants.length || !label) {
      problem.textContent = "Name the link and choose at least one permission.";
      return;
    }
    byId("create-link").disabled = true;
    try {
      const { url } = await call("access.issue", { label, grants });
      form.reset();
      warning.hidden = true;
      if (panel.open) {
        byId("private-link").hidden = false;
        output.value = url;
        output.select();
      }
    } catch (error) {
      problem.textContent = error.message;
    } finally {
      byId("create-link").disabled = false;
    }
  };
  let releaseList, linkList;
  return ({ access, releases }) => {
    byId("manage-access").hidden = !access.manage;
    byId("permissions").textContent =
      access.label +
      " · " +
      (access.manage ? "Full access" : access.grants.map(describe).join(" · "));
    if (!access.manage) return;
    const ids = releases.map((r) => r.id);
    if (releaseList !== JSON.stringify(ids)) {
      releaseList = JSON.stringify(ids);
      const selected = deploy.value;
      deploy.replaceChildren(
        new Option("No deployment access", ""),
        ...ids.map((id) => new Option(id.slice(0, 20) + "…", id)),
      );
      if (ids.includes(selected)) deploy.value = selected;
      deploy.onchange();
    }
    if (linkList !== JSON.stringify(access.links)) {
      linkList = JSON.stringify(access.links);
      list.replaceChildren(...access.links.map(row));
      if (!access.links.length) list.append(message("No shared links."));
    }
  };
}
