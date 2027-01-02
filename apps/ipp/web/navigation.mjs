import {
  cornerRadius,
  quarterSegments,
  storeLayers,
  tileSize,
} from "./ground.mjs";

function cells(axis, dx, dy) {
  return axis[0] * dx + axis[1] * dy;
}

// The straight lines that cut the corners of a shape, each with its opposite:
// how much X and the other axis count until they reach 1 on the line.
function corners(shape, w, h) {
  let cuts;
  if (shape === "diamond" || shape === "lozenge") cuts = [[1, 1]];
  // Its ends are as pointed as a square on its corner.
  else if (shape === "hexagon") cuts = [[1, h / w]];
  // Clip against the six chords of each quarter circle in the mesh.
  else if (shape === "pill" || shape === "round")
    cuts = Array.from({ length: quarterSegments }, (_, i) => {
      const step = Math.PI / (2 * quarterSegments);
      const angle = (i + 0.5) * step;
      const x = Math.cos(angle),
        y = Math.sin(angle);
      const diameter = 2 * cornerRadius(shape, h);
      const reach =
        (w - diameter) * x + (h - diameter) * y + diameter * Math.cos(step / 2);
      return [(w * x) / reach, (h * y) / reach];
    });
  return cuts?.flatMap(([x, y]) => [
    [x, y],
    [x, -y],
  ]);
}

// Intersect the viewing ray with an Area or app volume. The ray is parameterized by
// height above its midplane, so the highest intersection is nearest the eye.
function boxHit({ axisX, axisZ, w, h, d, elevation, shape }, dx, dy) {
  let low = -h / 2,
    high = h / 2;
  for (const [axis, span] of [
    [axisX, w],
    [axisZ, d],
  ]) {
    const offset = cells(axis, dx, dy);
    if (axis[2] === 0) {
      if (Math.abs(offset) > span / 2) return -Infinity;
      continue;
    }
    const a = (-span / 2 - offset) / axis[2];
    const b = (span / 2 - offset) / axis[2];
    low = Math.max(low, Math.min(a, b));
    high = Math.min(high, Math.max(a, b));
  }
  if (high < low) return -Infinity;
  if (shape === "store") {
    // Its depth spans exactly one tile. Use the same gaps as the mesh.
    for (const [bottom, top] of storeLayers(h, d / tileSize)) {
      const hit = Math.min(high, top - h / 2);
      if (hit >= Math.max(low, bottom - h / 2)) return elevation - h / 2 + hit;
    }
    return -Infinity;
  }
  // Clip the same ray against a cylinder or an extrusion with cut corners.
  // Work in normalized local coordinates so elliptical caps pick correctly too.
  const cuts = corners(shape, w, h);
  if (cuts || shape === "cylinder" || shape === "circle") {
    const x = (2 * cells(axisX, dx, dy)) / w,
      vx = (2 * axisX[2]) / w;
    const other = shape === "cylinder" || shape === "lozenge";
    const y = other ? (2 * cells(axisZ, dx, dy)) / d : 0,
      vy = other ? (2 * axisZ[2]) / d : 2 / h;
    if (cuts) {
      for (const [across, up] of cuts) {
        const v = across * vx + up * vy,
          p = across * x + up * y;
        if (Math.abs(v) < 1e-10) {
          if (Math.abs(p) > 1) return -Infinity;
        } else {
          const a = (-1 - p) / v,
            b = (1 - p) / v;
          low = Math.max(low, Math.min(a, b));
          high = Math.min(high, Math.max(a, b));
        }
      }
    } else {
      const a = vx * vx + vy * vy,
        b = x * vx + y * vy,
        c = x * x + y * y - 1;
      if (a < 1e-12) {
        if (c > 0) return -Infinity;
      } else {
        const r = b * b - a * c;
        if (r < 0) return -Infinity;
        low = Math.max(low, (-b - Math.sqrt(r)) / a);
        high = Math.min(high, (-b + Math.sqrt(r)) / a);
      }
    }
  }
  return high >= low ? elevation - h / 2 + high : -Infinity;
}

// Use the same pick for initial pointer capture and the worker's press check.
export function pickControl(controls, x, y) {
  let hit,
    nearest = -Infinity;
  for (let i = controls.length - 1; i >= 0; i--) {
    const c = controls[i];
    const dx = x - c.x - c.width / 2;
    const dy = y - c.y - c.height / 2 - dx * (c.slope ?? 0);
    if (Math.abs(dx) > c.width / 2 || Math.abs(dy) > c.height / 2) continue;
    const volume = c.volume ?? c.area;
    if (!volume) return c;
    const height = boxHit(volume, dx, dy);
    if (height > nearest) {
      nearest = height;
      hit = c;
    }
  }
  return hit;
}

/** Where the pointer is on the tiles of a floor, in cells from its middle. */
export function onFloor({ x, y, width, height, area }, at) {
  const [dx, dy] = [at.x - x - width / 2, at.y - y - height / 2];
  const place = (axis, span) =>
    Math.max(
      -span / 2,
      Math.min(span / 2, cells(axis, dx, dy) + (axis[2] * area.h) / 2),
    );
  return { x: place(area.axisX, area.w), z: place(area.axisZ, area.d) };
}

// Pick a gesture owner on pointerdown. A captured pane retains the pointer
// past its bounds, even if a repaint replaces every projected control.
// `events` are those of the canvas that nothing above the Shell took.
export function navigation(
  canvas,
  events,
  keys,
  { move, activate, controlAt, scroll, reposition, select, dial },
) {
  const pointers = new Map();
  let dragged, owner, dragScroll, dragArea, dragText, dragDial, blocked;
  canvas.style.touchAction = "none";
  canvas.addEventListener("contextmenu", (event) => event.preventDefault());

  function beginDrag({ address, area }, start) {
    // Measure from the original grab, even after a blocked move or a repaint.
    let { x, z } = area,
      held = false;
    return {
      move(event) {
        const dx = event.clientX - start.clientX,
          dy = event.clientY - start.clientY;
        if (!dragged && Math.hypot(dx, dy) < 5) return;
        dragged = true;
        // It goes on whole cells, and until then it is where the hand is.
        const at = {
          x: area.x + cells(area.axisX, dx, dy),
          z: area.z + cells(area.axisZ, dx, dy),
        };
        held = true;
        x = Math.round(at.x);
        z = Math.round(at.z);
        reposition({ address, x, z, held, at });
      },
      // However the drag ends, the Area must not stay in the air.
      drop() {
        if (!held) return;
        held = false;
        reposition({ address, x, z, held });
      },
    };
  }

  // How often the pointer was pressed at one place: a word, then a line.
  let clicked = { count: 0, at: 0, x: 0, y: 0 };
  /** Where the pointer is in a text, in the units of its window. */
  function beginText(target, start) {
    const now = performance.now();
    const again =
      now - clicked.at < 400 &&
      Math.hypot(start.offsetX - clicked.x, start.offsetY - clicked.y) < 5;
    const count = again ? (clicked.count % 3) + 1 : 1;
    clicked = { count, at: now, x: start.offsetX, y: start.offsetY };
    const tell = (phase, { offsetX, offsetY }) => {
      const { x, y, width, height, slope = 0, select: text } = target;
      const across = offsetX - x;
      const down = offsetY - y - slope * (across - width / 2);
      select(target, {
        phase,
        x: (across / width) * text.width,
        y: (down / height) * text.height,
        clicks: count,
        extend: !!start.shiftKey,
        jump: !!(start.ctrlKey || start.metaKey),
      });
    };
    tell("down", start);
    return tell;
  }
  function beginScroll(target, event) {
    const { thumb, step, position, max } = target.scroll;
    const origin = event.clientY;
    if (!thumb) {
      // Pull the document with the pointer (opposite to the thumb).
      return (y) =>
        scroll(target, { position: position - (y - origin) / step });
    }
    const travel = target.height - thumb;
    const localY =
      event.offsetY -
      target.y -
      (event.offsetX - target.x - target.width / 2) * target.slope;
    const top = (travel * position) / max;
    // Keep the grab point fixed inside the thumb. A press on the rest of
    // the track centres the thumb at the pointer and can continue dragging.
    const inside = localY >= top && localY <= top + thumb;
    const initial = inside ? top : localY - thumb / 2;
    const update = (y) =>
      scroll(target, { position: (max * (initial + y - origin)) / travel });
    if (!inside) update(origin);
    return update;
  }
  /** A dial goes to where it is pressed, and follows the pointer from there. */
  function beginDial(target, event) {
    const update = ({ offsetX }) =>
      dial(
        target,
        Math.max(0, Math.min(1, (offsetX - target.x) / target.width)),
      );
    update(event);
    return update;
  }
  events.addEventListener("pointerdown", (event) => {
    const target = controlAt(event.offsetX, event.offsetY);
    if (target?.editor) return;
    if (!pointers.size) {
      owner = target;
      blocked = !!owner && !owner.volume;
      dragged = event.button !== 0;
      // A finger scrolls a text, and taps to put the caret there.
      dragText =
        owner?.select && !dragged && event.pointerType !== "touch"
          ? beginText(owner, event)
          : undefined;
      dragScroll =
        owner?.scroll && !dragged && !dragText
          ? beginScroll(owner, event)
          : undefined;
      dragArea = owner?.area && !dragged ? beginDrag(owner, event) : undefined;
      dragDial =
        owner?.light?.dial && !dragged ? beginDial(owner, event) : undefined;
      if (owner?.scroll?.thumb || dragText || dragDial) dragged = true;
    } else {
      dragged = true;
      blocked ||= !!target && !target.volume;
      dragScroll = dragDial = undefined;
      dragArea?.drop();
      dragArea = undefined;
    }
    canvas.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, event);
  });
  events.addEventListener("pointermove", (event) => {
    const before = pointers.get(event.pointerId);
    const target = controlAt(event.offsetX, event.offsetY);
    if (!before) {
      canvas.style.cursor =
        target?.editor || target?.select
          ? "text"
          : target?.scroll?.thumb
            ? "ns-resize"
            : target?.light?.dial
              ? "ew-resize"
              : target?.area
                ? "move"
                : target && (!target.scroll || target.scroll.click)
                  ? "pointer"
                  : "grab";
      return;
    }
    const dx = event.clientX - before.clientX,
      dy = event.clientY - before.clientY;
    if (!dragged && Math.hypot(dx, dy) < 5) return;
    dragged = true;
    pointers.set(event.pointerId, event);
    if (dragText) {
      dragText("move", event);
      return;
    }
    if (dragDial) {
      dragDial(event);
      return;
    }
    if (dragScroll) {
      canvas.style.cursor = owner.scroll.thumb ? "ns-resize" : "grabbing";
      dragScroll(event.clientY);
      return;
    }
    if (dragArea) {
      canvas.style.cursor = "grabbing";
      dragArea.move(event);
      return;
    }
    // Never let a GUI drag turn into an orbit. While moving across a GUI
    // from the grid, consume motion there without accumulating a jump.
    if (
      blocked ||
      (target && !target.volume && !(owner?.volume && target.area))
    )
      return;
    canvas.style.cursor = "grabbing";
    if (pointers.size === 2) {
      const other = Array.from(pointers.values()).find(
        (p) => p.pointerId !== event.pointerId,
      );
      const distance = (p) =>
        Math.max(
          8,
          Math.hypot(p.clientX - other.clientX, p.clientY - other.clientY),
        );
      move([
        0,
        0,
        dx / 2,
        dy / 2,
        Math.log(distance(before) / distance(event)),
      ]);
    } else if (pointers.size === 1) {
      move(
        event.shiftKey || event.buttons & 6
          ? [0, 0, dx, dy, 0]
          : [dx, dy, 0, 0, 0],
      );
    }
  });
  function release(event) {
    if (!pointers.delete(event.pointerId)) return;
    if (!pointers.size) {
      canvas.style.cursor = "grab";
      if (event.type === "pointerup") dragArea?.move(event);
      dragArea?.drop();
      const target = controlAt(event.offsetX, event.offsetY);
      const text = owner?.select && !dragged && event.type === "pointerup";
      if (text) beginText(owner, event)("up", event);
      else dragText?.("up", event);
      dragText = undefined;
      if (
        !text &&
        !dragged &&
        event.type === "pointerup" &&
        target?.action === owner?.action &&
        target?.address === owner?.address &&
        target?.owner === owner?.owner
      )
        activate(event.offsetX, event.offsetY);
      owner = undefined;
      dragScroll = undefined;
      dragArea = undefined;
    }
  }
  for (const name of ["pointerup", "pointercancel", "lostpointercapture"])
    events.addEventListener(name, release);
  events.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      if (pointers.size) return;
      const target = controlAt(event.offsetX, event.offsetY);
      if (target?.scroll) {
        const scale =
          event.deltaMode === 1
            ? 1
            : event.deltaMode === 2
              ? target.height / target.scroll.step
              : 1 / target.scroll.step;
        scroll(target, { delta: event.deltaY * scale });
        return;
      }
      if (target) return;
      const scale =
        event.deltaMode === 1
          ? 16
          : event.deltaMode === 2
            ? canvas.clientHeight
            : 1;
      const zoom = event.deltaY * scale * (event.ctrlKey ? 0.009 : 0.0015);
      move([0, 0, 0, 0, Math.min(0.6, Math.max(-0.6, zoom))]);
    },
    { passive: false },
  );
  keys.addEventListener("keydown", (event) => {
    if (
      event.defaultPrevented ||
      event.target.dataset?.ippNativeText ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    )
      return;
    const delta = {
      ArrowLeft: [0, 0, 52, 0, 0],
      ArrowRight: [0, 0, -52, 0, 0],
      ArrowUp: [0, 0, 0, 52, 0],
      ArrowDown: [0, 0, 0, -52, 0],
      "+": [0, 0, 0, 0, -0.16],
      "=": [0, 0, 0, 0, -0.16],
      "-": [0, 0, 0, 0, 0.16],
    }[event.key];
    if (Array.isArray(delta)) {
      event.preventDefault();
      move(delta);
    }
  });
}
