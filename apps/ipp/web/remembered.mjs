// What this browser remembers of how AOS looks. A page can have no storage, and
// then it just forgets.
const key = "aos-light";

export function remembered() {
  try {
    const value = JSON.parse(globalThis.localStorage?.getItem(key) ?? "{}");
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}
export function remember(change) {
  try {
    const value = JSON.stringify({ ...remembered(), ...change });
    globalThis.localStorage?.setItem(key, value);
  } catch {}
}
