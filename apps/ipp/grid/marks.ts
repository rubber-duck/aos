// What an agent is doing, as a small piece of the front row of its floor. These
// are the same cells and the same flag that a floor and a panel have, so a list
// reads like the World. See docs/architecture/visual-language.md.
import type { FloorState } from "@ipp/area";

/** What a mark has besides its rectangle. */
type Look = {
  finish: "cells" | "flag";
  total?: number;
  done?: number;
  running?: boolean;
  failed?: boolean;
};
const row: Look = { finish: "cells", total: 2 };
const marks: Record<FloorState, Look> = {
  /** One step is there and the next one runs. */
  busy: { ...row, done: 1, running: true },
  /** It waits for you, so it stands up. */
  attention: { finish: "flag" },
  /** The step that failed is crossed out. */
  error: { ...row, done: 1, failed: true },
  /** Finished well and not looked at yet: one plate with a green edge. */
  done: { ...row, done: 2 },
};

/**
 * The part for one with the finish "mark", which names the `state` of an agent
 * and its rectangle. Without a state it is two empty places. What failed stays
 * crossed out after you have `seen` it, but it is calm.
 */
export function markOf<
  Part extends { x: number; y: number; width?: number; w?: number },
>({
  state,
  seen,
  ...part
}: Part & {
  state?: FloorState | null;
  seen?: boolean;
}) {
  const mark = {
    ...part,
    ...((state && marks[state]) ?? row),
    ...(seen && { claimed: true }),
  };
  if (mark.finish !== "flag") return mark;
  // One tile in the middle of the row.
  const { x, w = 0, width = w } = part;
  return { ...mark, x: x + 0.2 * width, width: 0.6 * width };
}
