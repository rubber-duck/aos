// Match the IPP orthographic LookAt basis to project interactive footprints.
export function boxProjection(width, height, view) {
  const [tx, ty, tz, yaw, pitch, orthoHeight] = view;
  const lookAt = [tx, ty, tz];
  const a = (yaw * Math.PI) / 180,
    b = (pitch * Math.PI) / 180;
  const ca = Math.cos(a),
    sa = Math.sin(a),
    cb = Math.cos(b),
    sb = Math.sin(b);
  const scale = height / orthoHeight;
  const project = ([u, v, s]) => {
    const [dx, dy, dz] = [u, v, s].map((n, i) => n - lookAt[i]);
    return [
      width / 2 + scale * (ca * dx - sa * dz),
      height / 2 + scale * (sb * (sa * dx + ca * dz) - cb * dy),
    ];
  };
  // Inverse projection on a horizontal plane, in cells per CSS pixel.
  // The third component follows the viewing ray per unit of elevation.
  const axisX = [ca / scale, sa / (scale * sb), (sa * cb) / sb];
  const axisZ = [-sa / scale, ca / (scale * sb), (ca * cb) / sb];
  return ([x, y, z], [w, h, d]) => {
    const [cx, cy] = project([x, y, z]);
    const rx = ((w * ca + d * Math.abs(sa)) * scale) / 2;
    const ry = ((h * cb + (w * Math.abs(sa) + d * ca) * sb) * scale) / 2;
    return {
      x: cx - rx,
      y: cy - ry,
      width: rx * 2,
      height: ry * 2,
      volume: { elevation: y + h / 2, w, h, d, axisX, axisZ },
    };
  };
}
