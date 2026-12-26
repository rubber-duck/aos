// The manager owns the floor and anchor. The separate actor authors everything
// above the minimum X/Z corner in its own session on the spatial child.
export function bounds({ x, z, width, depth, elevation }) {
  const thickness = Math.min(elevation, 0.5);
  return { at: [x, elevation - thickness, z], size: [width, thickness, depth] };
}

// Find two facing edges. Drop to the common floor before crossing over
// to the receiving Area. Both endpoints follow their own allocations.
export function link(origin, floor) {
  const [x, , z] = floor.at;
  const [w, , d] = floor.size;
  const [left, , back] = origin.at;
  const right = left + origin.size[0],
    front = back + origin.size[2];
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
  // Areas side by side still need distinct terminals.
  if (a === b && source === target) source += source < end ? 1 : -1;
  const point = (side, axis) => (alongZ ? [side, 0, axis] : [axis, 0, side]);
  const turn = Math.floor((a + b) / 2);
  return {
    from: { on: origin, edge: from, offset: source - start },
    to: { on: floor, edge: to, offset },
    via: [
      point(source, a),
      point(source, turn),
      point(target, turn),
      point(target, b),
    ],
  };
}
