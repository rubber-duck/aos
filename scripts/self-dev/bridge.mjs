const signIn = document.querySelector("#sign-in");
const field = document.querySelector("#access-code");
const problem = document.querySelector("#sign-in-error");
const preview = document.querySelector("#preview");
const listeners = new Set();
const frames = new Map();
const key = "aos.studio";
const layoutKey = key + ".layout";
let connected = Promise.withResolvers();
let credential, snapshot, disconnected;
const headers = () => ({ Authorization: "Bearer " + credential });

export async function call(op, params = {}) {
  await connected.promise;
  const response = await fetch("/call", {
    method: "POST",
    headers: { ...headers(), "Content-Type": "application/json" },
    redirect: "error",
    body: JSON.stringify({ op, params }),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error);
  return result.value;
}
export function subscribe(listener) {
  listeners.add(listener);
  if (snapshot) listener(snapshot);
  return () => listeners.delete(listener);
}

function mount(view, active) {
  let record = frames.get(view.ticket);
  if (!record) {
    const iframe = document.createElement("iframe");
    iframe.title = "AOS browser";
    iframe.setAttribute(
      "sandbox",
      "allow-scripts allow-same-origin allow-pointer-lock allow-downloads",
    );
    const url = new URL(view.origin);
    url.searchParams.set("studio", location.origin);
    url.searchParams.set("preview", view.ticket);
    // A new tab opens an interactive built-in app. Later switches restore
    // the tab's own layout, including an intentionally empty world.
    const launch = sessionStorage.getItem(layoutKey) ? "" : "assistant&";
    url.hash = `${launch}code=${view.code}`;
    iframe.src = url.href;
    record = { iframe, view };
    frames.set(view.ticket, record);
    preview.append(iframe);
  }
  record.active = active;
  record.iframe.inert = !active;
  record.iframe.style.opacity = active ? "1" : "0";
  record.iframe.style.pointerEvents = active ? "auto" : "none";
  if (active && record.layout) sessionStorage.setItem(layoutKey, record.layout);
}

addEventListener("message", (event) => {
  const ticket = event.data?.ticket;
  const record = frames.get(ticket);
  if (
    !record ||
    record.view.origin !== event.origin ||
    event.source !== record.iframe.contentWindow
  )
    return;
  const { type, layout, world, pin, sequence, drawCalls, error } = event.data;
  if (type === "connected") {
    event.source.postMessage(
      { ticket, layout: JSON.parse(sessionStorage.getItem(layoutKey)) },
      event.origin,
    );
  } else if (type === "layout" && layout?.format === 1) {
    const value = JSON.stringify(layout);
    if (value.length > 128 * 1024) return;
    record.layout = value;
    if (record.active) sessionStorage.setItem(layoutKey, value);
  } else if ((type === "presented" && !record.active) || type === "failed") {
    call("present", { ticket, world, pin, sequence, drawCalls, error }).catch(
      console.warn,
    );
  }
});

function receive({ live, pending, ...state }) {
  for (const [ticket, record] of frames) {
    if (ticket !== live?.ticket && ticket !== pending?.ticket) {
      record.iframe.remove();
      frames.delete(ticket);
    }
  }
  if (live) mount(live, true);
  if (pending) mount(pending, false);
  // Observing is side-effect free. The local operator explicitly asks to
  // resume its selected release when reconnecting to a new launcher.
  if (
    !snapshot &&
    state.access.manage &&
    state.phase === "idle" &&
    state.active
  )
    void call("resume").catch(console.warn);
  state.preview = !!live;
  snapshot = state;
  for (const listener of listeners) listener(state);
}

function promptForCode(message) {
  problem.textContent = message;
  if (!signIn.open) signIn.showModal();
  field.focus();
}
async function connect(value) {
  if (disconnected) {
    // Drop old project data, edit handles and dialogs before another login.
    sessionStorage.setItem(key, value);
    location.reload();
    return;
  }
  credential = value;
  const button = signIn.querySelector("button");
  button.disabled = true;
  try {
    const response = await fetch("/events", {
      headers: headers(),
      redirect: "error",
    });
    if (!response.ok) throw Error((await response.json()).error);
    sessionStorage.setItem(key, value);
    field.value = "";
    signIn.close();
    connected.resolve();
    const reader = response.body
      .pipeThrough(new TextDecoderStream())
      .getReader();
    let data = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      data += chunk.value;
      const lines = data.split("\n");
      data = lines.pop();
      for (const line of lines) receive(JSON.parse(line));
    }
    throw Error("Studio disconnected");
  } catch (error) {
    if (snapshot) {
      // Retire this launcher's previews before another credential connects.
      for (const { iframe } of frames.values()) iframe.remove();
      frames.clear();
      connected = Promise.withResolvers();
      snapshot = undefined;
      disconnected = true;
      for (const dialog of document.querySelectorAll("dialog[open]"))
        dialog.close();
      document.querySelector("main").hidden = true;
      document.querySelector("header").hidden = true;
      sessionStorage.removeItem(layoutKey);
    }
    sessionStorage.removeItem(key);
    promptForCode(error.message);
  } finally {
    button.disabled = false;
  }
}
signIn.addEventListener("cancel", (event) => event.preventDefault());
signIn.querySelector("form").onsubmit = (event) => {
  event.preventDefault();
  void connect(field.value.trim());
};
const code =
  new URLSearchParams(location.hash.slice(1)).get("code") ||
  sessionStorage.getItem(key);
history.replaceState(null, "", location.pathname);
if (code) void connect(code);
else promptForCode("");

// A freshly restarted launcher can issue a new link for the same address.
// Following it in the existing tab changes only the fragment.
addEventListener("hashchange", () => {
  const value = new URLSearchParams(location.hash.slice(1)).get("code");
  if (!value) return;
  if (!signIn.open) {
    location.reload();
    return;
  }
  history.replaceState(null, "", location.pathname);
  void connect(value);
});
