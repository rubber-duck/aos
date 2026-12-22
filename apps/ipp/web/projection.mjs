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

// A window is a vertical plane in its owner's local world. Regions on it are
// in canvas units and become skewed rectangles under the same camera.
export function planeProjection(viewport, view, area, pane) {
  const [tx, ty, tz, yaw, pitch, h] = view;
  // From above there is nothing left of a vertical plane to read or press.
  if (pitch > 83) return;
  const a = (yaw * Math.PI) / 180,
    b = (pitch * Math.PI) / 180;
  const zoom = viewport.height / h,
    sa = Math.sin(a),
    ca = Math.cos(a),
    sb = Math.sin(b),
    cb = Math.cos(b);
  const x = area.x + pane.x - tx,
    y = area.elevation + pane.y + pane.height - ty,
    z = area.z + pane.z - tz;
  const left = viewport.width / 2 + zoom * (ca * x - sa * z);
  const top = viewport.height / 2 + zoom * (sb * (sa * x + ca * z) - cb * y);
  const slope = (sa * sb) / ca;
  const across = (zoom * ca) / pane.units,
    scale = (zoom * cb) / pane.units;
  return {
    /** CSS pixels per canvas unit, measured down the window. */
    scale,
    rect(region) {
      const width = region.width * across;
      return {
        x: left + region.x * across,
        y: top + region.y * scale + slope * (region.x * across + width / 2),
        width,
        height: region.height * scale,
        slope,
      };
    },
  };
}
