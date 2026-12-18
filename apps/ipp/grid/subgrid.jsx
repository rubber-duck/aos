import { AttachedWorld, Entity, Transform } from "@ipp/react";
import { Connection, GridArea } from "./controls.jsx";

const spatial = { mode: "spatial" };
const child = {
  create: {
    temporary: true,
    selectedSystems: [
      "ipp.animation",
      "ipp.asset-dependencies",
      "ipp.hierarchy",
      "ipp.look-at",
      "ipp.final-propagation",
      "ipp.geometry",
      "ipp.surface",
      "ipp.world-attachment",
      "ipp.camera",
      "ipp.render",
    ],
  },
};

// The glass shader takes linear RGB. Actor-facing colors are sRGB.
export function linearColor(hex) {
  return [1, 3, 5].map((i) => {
    const n = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  });
}

// Find two facing edges. Drop to the common floor before crossing over
// to the receiving shelf. Both endpoints follow their own allocations.
function link(sourceShelf, shelf) {
  const [x, , z] = shelf.at;
  const [w, , d] = shelf.size;
  const [left, , back] = sourceShelf.at;
  const right = left + sourceShelf.size[0],
    front = back + sourceShelf.size[2];
  const alongZ =
    Math.max(z - front, back - z - d) >= Math.max(x - right, left - x - w);
  const forward = alongZ ? z >= front : x >= right;
  const from = alongZ
    ? forward
      ? "front"
      : "back"
    : forward
      ? "right"
      : "left";
  const to = alongZ ? (forward ? "back" : "front") : forward ? "left" : "right";
  const offset = Math.floor((alongZ ? w : d) / 2);
  const target = (alongZ ? x : z) + offset;
  const start = alongZ ? left : back;
  const end = alongZ ? right : front;
  const inset = end - start > 1 ? 1 : 0;
  let source = Math.max(start + inset, Math.min(end - inset, target));
  const a = alongZ ? (forward ? front : back) : forward ? right : left;
  const b = alongZ ? (forward ? z : z + d) : forward ? x : x + w;
  // Side-by-side shelves still need distinct terminals.
  if (a === b && source === target) source += source < end ? 1 : -1;
  const point = (side, axis) => (alongZ ? [side, 0, axis] : [axis, 0, side]);
  const turn = Math.floor((a + b) / 2);
  return {
    from: { on: sourceShelf, edge: from, offset: source - start },
    to: { on: shelf, edge: to, offset },
    via: [
      point(source, a),
      point(source, turn),
      point(target, turn),
      point(target, b),
    ],
  };
}

// The manager owns the shelf and anchor. The separate actor authors everything
// above the minimum X/Z corner in its own session on the spatial child.
export function bounds({ x, z, width, depth, elevation }) {
  const thickness = Math.min(elevation, 0.5);
  return { at: [x, elevation - thickness, z], size: [width, thickness, depth] };
}

export function Subgrid({ area, shader, sourceShelf, active }) {
  const { id, x, z, elevation, color, ref } = area;
  const anchor = `${id}-anchor`;
  const shelf = bounds(area);
  // Irrational steps on both grid axes keep adjacent routes out of phase.
  // A route and both its contacts must share the same offset.
  const phase = x * Math.SQRT2 + z * Math.sqrt(3);
  const delay = phase - Math.floor(phase);
  return (
    <>
      <GridArea
        active={active}
        delay={delay}
        id={id}
        {...shelf}
        shader={shader}
        tint={linearColor(color)}
      />
      {sourceShelf && (
        <Connection
          id={`${id}-link`}
          delay={delay}
          shader={shader}
          tint={linearColor(area.connector)}
          {...link(bounds(sourceShelf), shelf)}
        />
      )}
      <Entity id={anchor}>
        <Transform x={x} y={elevation} z={z} />
      </Entity>
      <AttachedWorld
        ref={ref}
        anchor={anchor}
        child={child}
        attachment={spatial}
      />
    </>
  );
}
