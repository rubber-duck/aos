// The line around the control that has the focus in a panel of native controls.
// There is one for the whole panel, and it runs to whatever gets the focus next.
import { useEffect, useSyncExternalStore } from "react";
import { type ReactFieldState, useField } from "@ipp/react";
import { seconds } from "../web/language.mjs";
import { FocusLine } from "./ground.tsx";

/** A rectangle of a panel, in its pixels. */
type Bounds = { x: number; y: number; width: number; height: number };
type Listener = () => void;
export type Focus = ReturnType<typeof createFocus>;

/**
 * Holds which control of one panel has the focus, and where it is. The place of
 * a control comes a little later than its focus, and until then the line stays
 * with the one before, so that it can run over from there.
 */
export function createFocus() {
  let at: (Bounds & { of: string }) | undefined, holder: string | undefined;
  const heard = new Set<Listener>();
  const put = (next: typeof at) => {
    at = next;
    for (const listener of heard) listener();
  };
  return {
    get: () => at,
    enter(of: string) {
      holder = of;
    },
    /** The control `of` is at this place, or nothing of it is in view. */
    put: (of: string, place: Bounds | undefined) =>
      holder === of && put(place && { of, ...place }),
    /** It lost the focus. If another control gets it, that is told next. */
    leave(of: string) {
      if (holder !== of) return;
      holder = undefined;
      setTimeout(() => holder ?? put(undefined), 1000 * seconds.touch);
    },
    subscribe(listener: Listener) {
      heard.add(listener);
      return () => heard.delete(listener);
    },
  };
}

/** A number of an entity. IPP has to report it first, and until then it is NaN. */
export const numberOf = ({ value }: ReactFieldState) =>
  typeof value === "number" ? value : Number.NaN;
function useRect(entity: string): Bounds {
  const [x, y, width, height] = ["x", "y", "width", "height"].map((field) =>
    numberOf(useField(entity, "CanvasBounds", field)),
  );
  return { x, y, width, height };
}

/**
 * Is there while the control `id` has the focus, and tells `focus` where that
 * is. What has scrolled out of its `view` has no line there. `front` is how far
 * the control stands out below its rectangle.
 */
export function Focused({
  id,
  view = id,
  front = 0,
  focus,
}: {
  id: string;
  view?: string;
  front?: number;
  focus: Focus;
}) {
  const own = useRect(id);
  const room = useRect(view);
  const inside = view === id ? front : 0;
  const x = Math.max(own.x, room.x),
    y = Math.max(own.y, room.y),
    width = Math.min(own.x + own.width, room.x + room.width) - x,
    height =
      Math.min(own.y + own.height + front, room.y + room.height + inside) - y;
  const known = !Number.isNaN(own.width) && !Number.isNaN(room.width);
  useEffect(() => {
    focus.enter(id);
    return () => focus.leave(id);
  }, [focus, id]);
  useEffect(() => {
    if (!known) return;
    const seen = width > 0 && height > 0;
    focus.put(id, seen ? { x, y, width, height } : undefined);
  }, [focus, id, known, x, y, width, height]);
  return null;
}

export function PanelFocus({
  focus,
  ...line
}: {
  focus: Focus;
  /** The size of the panel. */
  width: number;
  height: number;
  layer: number;
  reduced: boolean;
}) {
  const at = useSyncExternalStore(focus.subscribe, focus.get);
  return at ? <FocusLine id="panel-focus" at={at} {...line} /> : null;
}
