// The line around the control that has the focus in a panel of native controls.
// There is one for the whole panel, and it runs to whatever gets the focus next.
import { useEffect, useSyncExternalStore } from "react";
import { useField } from "@ipp/react";
import { seconds } from "../web/language.mjs";
import { FocusLine } from "./ground.jsx";

/**
 * Holds which control of one panel has the focus, and where it is. The place of
 * a control comes a little later than its focus, and until then the line stays
 * with the one before, so that it can run over from there.
 */
export function createFocus() {
  let at, holder;
  const heard = new Set();
  const put = (next) => {
    at = next;
    for (const listener of heard) listener();
  };
  return {
    get: () => at,
    enter(of) {
      holder = of;
    },
    /** The control `of` is at this place, or nothing of it is in view. */
    put: (of, place) => holder === of && put(place && { of, ...place }),
    /** It lost the focus. If another control gets it, that is told next. */
    leave(of) {
      if (holder !== of) return;
      holder = undefined;
      setTimeout(() => holder ?? put(undefined), 1000 * seconds.touch);
    },
    subscribe(listener) {
      heard.add(listener);
      return () => heard.delete(listener);
    },
  };
}

function useRect(entity) {
  const [x, y, width, height] = ["x", "y", "width", "height"].map(
    (field) => useField(entity, "CanvasBounds", field).value,
  );
  return { x, y, width, height };
}

/**
 * Is there while the control `id` has the focus, and tells `focus` where that
 * is. What has scrolled out of its `view` has no line there. `front` is how far
 * the control stands out below its rectangle.
 */
export function Focused({ id, view = id, front = 0, focus }) {
  const own = useRect(id);
  const room = useRect(view);
  const inside = view === id ? front : 0;
  const x = Math.max(own.x, room.x),
    y = Math.max(own.y, room.y),
    width = Math.min(own.x + own.width, room.x + room.width) - x,
    height =
      Math.min(own.y + own.height + front, room.y + room.height + inside) - y;
  const known = own.width !== undefined && room.width !== undefined;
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

export function PanelFocus({ focus, ...line }) {
  const at = useSyncExternalStore(focus.subscribe, focus.get);
  return at ? <FocusLine id="panel-focus" at={at} {...line} /> : null;
}
