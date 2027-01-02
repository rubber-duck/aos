// Its colors, see schemes.mjs. The style sheet has all of them. This page can not
// load anything else yet, so it reads what remembered.mjs has written.
function colors() {
  const asked = new URLSearchParams(location.search).get("scheme");
  if (asked) return asked;
  try {
    return JSON.parse(localStorage.getItem("aos-light")).scheme;
  } catch {}
}
document.documentElement.dataset.scheme = colors() ?? "";
const form = document.querySelector("form");
if (form) {
  const code = form.querySelector("input");
  if (window === top) code.focus();
  const error = form.querySelector("#error");
  const toggle = form.querySelector('button[type="button"]');
  const submit = form.querySelector('button[type="submit"]');
  toggle.onclick = () => {
    code.type = code.type === "password" ? "text" : "password";
    toggle.textContent = code.type === "password" ? "Show" : "Hide";
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    signIn(code.value);
  };
  async function signIn(value) {
    if (submit.disabled) return;
    submit.disabled = true;
    error.textContent = "";
    try {
      const response = await fetch("/login", {
        method: "POST",
        body: value,
        redirect: "error",
      });
      if (response.ok) {
        code.value = "";
        location.reload();
        return;
      }
      error.textContent = "Check your access code and try again.";
      code.select();
    } catch {
      error.textContent = "Couldn’t reach the AOS server.";
    }
    submit.disabled = false;
  }
  useLink(signIn);
} else {
  // A signed-in tab keeps its current session and conversations.
  useLink();
}

function useLink(signIn) {
  function consume() {
    const url = new URL(location.href);
    const parts = url.hash.slice(1).split("&");
    const link = parts.find((part) => part.startsWith("code="));
    if (!link) return;
    url.hash = parts.filter((part) => !part.startsWith("code=")).join("&");
    history.replaceState(history.state, "", url);
    const value = new URLSearchParams(link).get("code");
    if (value) signIn?.(value);
  }
  consume();
  window.addEventListener("hashchange", consume);
}
