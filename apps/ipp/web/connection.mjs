// Whether this Shell reaches its server. The owner of the link says so, and
// the page repeats what its worker says. Everyone else only reads it.
const listeners = new Set();
let current = { state: "connected" };

export const connection = {
  /** `{ state: "connected" }` or `{ state: "lost", since }`. */
  get current() {
    return current;
  },
  /** Calls `listener` now and after each change. Returns how to stop that. */
  subscribe(listener) {
    const entry = () => listener(current);
    listeners.add(entry);
    entry();
    return () => {
      listeners.delete(entry);
    };
  },
};

export function setConnection(next) {
  current = next;
  for (const entry of [...listeners]) entry();
}
