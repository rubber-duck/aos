// Which look AOS has: the plain one or neon, and how the user has set its light.
// The camera tells the materials of the World, see neon.ts. Panels, controls and
// text take it from here, and the page says it to each application.
import { useSyncExternalStore } from "react";

/** Panels follow the dial for the glow in this many steps. */
const steps = 5;
export type Look = { neon: boolean; beacon: boolean; glow: number };
let look: Readonly<Look> = { neon: false, beacon: false, glow: 1 };
const heard = new Set<() => void>();
const current = () => look;
function listen(changed: () => void) {
  heard.add(changed);
  return () => heard.delete(changed);
}

/** Every panel that this copy of the library draws changes at once. */
export function setLook({ neon, beacon, glow = 1 }: Partial<Look> = {}) {
  const next = {
    neon: neon === true,
    beacon: beacon === true,
    glow: Math.round(glow * steps) / steps,
  };
  if (
    next.neon === look.neon &&
    next.beacon === look.beacon &&
    next.glow === look.glow
  )
    return;
  look = next;
  for (const changed of heard) changed();
}
export const useLook = () => useSyncExternalStore(listen, current, current);
export const useNeon = () => useLook().neon;
