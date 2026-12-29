// The manager owns the floor and anchor. The separate actor authors everything
// above the minimum X/Z corner in its own session on the spatial child.
export function bounds({ x, z, width, depth, elevation }) {
  const thickness = Math.min(elevation, 0.5);
  return { at: [x, elevation - thickness, z], size: [width, thickness, depth] };
}
