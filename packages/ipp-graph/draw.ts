import type { DepthOptions } from "./depth";
import { arrange, type Point } from "./layout";
import { add, Geometry, mul, pane, cable } from "./geometry";
import { symbol } from "./symbol";
import type { Graph, Links } from "./model";
type Label = {
  text: string;
  at: Point;
  color: string;
  size: number;
  width: number;
  height: number;
  tilt: number;
};
const ice: Point = [0.24, 0.65, 0.76],
  gold: Point = [1, 0.68, 0.26];

export type GraphOptions = {
  /** Stable within the host world. */
  id: string;
  /** Shelf-local lower corner and dimensions in world units. */
  origin?: Point;
  size: Point;
  mode?: "flat" | "spatial";
  focus?: string;
  /** Combine links between platforms. Original routes remain available through arrange. */
  links?: Links;
  /** Show a single connection, indexed within the focused node's visible links. */
  connection?: number;
  depth?: DepthOptions;
};
export type GraphVolume = {
  viewId: string;
  nodeId: string;
  at: Point;
  size: Point;
  shape: string;
  action: string;
  tip: string;
};

export function graphCenter({
  origin = [0, 0, 0],
  size,
}: Pick<GraphOptions, "origin" | "size">): Point {
  return add(origin, [size[0] / 2, size[1] * 0.435, size[2] / 2]);
}

function brackets(mesh: Geometry, at: Point, size: Point) {
  for (const x of [-1, 1])
    for (const y of [-1, 1]) {
      const p = add(at, [
        x * (size[0] / 2 + 0.22),
        y * (size[1] / 2 + 0.21),
        size[2] / 2 + 0.065,
      ]);
      for (const d of [
        [-x * 0.27, 0, 0],
        [0, -y * 0.26, 0],
      ] as Point[])
        mesh.tube(p, add(p, d), 0.028, 0.028, gold);
    }
}

export function graphView(graph: Graph, options: GraphOptions) {
  const { id, origin = [0, 0, 0], size, focus, mode = "spatial" } = options;
  const links = options.links ?? graph.layout?.links;
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(id))
    throw Error("Invalid graph view ID");
  if (
    size.length !== 3 ||
    size.some((v) => !Number.isFinite(v) || v <= 0) ||
    origin.length !== 3 ||
    !origin.every(Number.isFinite)
  )
    throw Error("Invalid graph bounds");
  if (mode !== "flat" && mode !== "spatial") throw Error("Invalid graph mode");
  const spatial = mode === "spatial";
  const { nodes, boxes, paths, layers, trays, bundles } = arrange(
    graph,
    spatial,
    options.depth,
  );
  const connections = focus
    ? paths.filter((e) => e.source === focus || e.target === focus)
    : [];
  const selected =
    options.connection === undefined
      ? undefined
      : connections[options.connection];
  if (options.connection !== undefined && !selected)
    throw Error("Unknown graph connection");
  const grouped =
    spatial &&
    boxes.length > 0 &&
    (links === "bundled" ||
      (links !== "all" &&
        ((trays.length > boxes.length && layers.length > 1) ||
          (paths.length > 1.5 * nodes.length &&
            bundles.some((b) => b.links.length > 1)))));
  const bundled = grouped && !selected;
  const neighbors = new Set<string>();
  if (grouped || selected)
    for (const e of selected ? [selected] : connections) {
      neighbors.add(e.target);
      neighbors.add(e.source);
    }
  const center = graphCenter(options);
  // Fit each instance independently. Reserve space above the center for
  // group titles and account for detours beyond the first and last nodes.
  const extent = [0, 0, 0, 0];
  function include([x, y, z]: Point, [w, h, d]: Point) {
    extent[0] = Math.max(extent[0], Math.abs(x) + w / 2);
    extent[1] = Math.max(extent[1], -y + h / 2);
    extent[2] = Math.max(extent[2], Math.abs(z) + d / 2);
    extent[3] = Math.max(extent[3], y + h / 2);
  }
  for (const item of [...nodes, ...boxes, ...trays])
    include(item.at, item.size);
  for (const tray of trays)
    if (tray.titleAt) include(tray.titleAt, [tray.size[0], 0.83, 0.1]);
  if (grouped)
    for (const b of bundles)
      for (const p of b.path) include(p, [0.2, 0.2, 0.2]);
  else
    for (const route of paths) {
      for (const point of route.path) include(point, [0.25, 0.25, 0.25]);
      if (route.label) include(route.labelAt, [3.2, 1.1, 0.3]);
    }
  const scale = Math.min(
    1.48,
    (size[0] * 0.49) / (extent[0] || 1),
    (size[1] * 0.412) / (extent[1] || 1),
    (size[2] * 0.455) / (extent[2] || 1),
    (size[1] * 0.54) / (extent[3] || 1),
  );
  const place = (point: Point) => add(center, point, scale);
  const mesh = new Geometry(place);
  const skins = new Map<string, Geometry>();
  const labels: Label[] = [];
  const volumes: GraphVolume[] = [];
  function glass(
    at: Point,
    size: Point,
    form: string,
    shape: string,
    hot = false,
  ) {
    // Keep every shape in its original batch when focus changes. Moving
    // it between materials can leave a hole while IPP loads the new mesh.
    const batch = skins.get(form) ?? new Geometry(place);
    skins.set(form, batch);
    pane(batch, at, size, shape, !spatial, hot);
  }
  function label(
    value: string,
    at: Point,
    w: number,
    em: number,
    color = "#f1ffff",
    tilt = 0,
  ) {
    const chars = Array.from(value);
    const text =
      chars.length > 23 ? chars.slice(0, 20).join("") + "..." : value;
    const size = Math.min(em, (w - 0.12) / (0.54 * Array.from(text).length));
    labels.push({
      text,
      at: place(at),
      width: w * scale,
      height: w * 0.34 * scale,
      size: size * scale,
      color,
      tilt,
    });
  }
  for (const box of boxes) glass(box.at, box.size, box.kind, "box");
  for (const tray of trays) {
    if (trays.length > boxes.length) glass(tray.at, tray.size, "tray", "box");
    if (tray.titleAt && tray.label) {
      const w = Math.min(
        tray.size[0],
        Math.max(2.5, 0.78 + 0.29 * tray.label.length),
      );
      glass(tray.titleAt, [w, 1, 0.075], "heading", "plaque");
      label(
        tray.label,
        add(tray.titleAt, [0, 0, 0.085]),
        w - 0.31,
        0.55,
        "#effaff",
      );
    }
  }
  if (bundled)
    for (const b of bundles) {
      const focused = b.links.some(
        (i) => paths[i].source === focus || paths[i].target === focus,
      );
      const color = focused ? gold : connections.length ? mul(ice, 0.48) : ice;
      cable(
        mesh,
        b.path,
        color,
        b.links.every((i) => paths[i].dotted),
        "none",
        0.045,
      );
      for (const pt of [b.path[0], b.path[b.path.length - 1]])
        glass(pt, [0.18, 0.16, 0.18], "port", "box", focused);
    }
  for (const node of nodes) {
    const { at, size, kind } = node;
    const [w, , d] = size;
    const hot = node.id === focus;
    const store = kind === "cylinder";
    const color = hot ? gold : ice;
    const shape =
      kind === "circle" || kind === "diamond" || (store && !node.plaque)
        ? kind
        : "box";
    if (node.plaque) glass(at, size, "plaque", "plaque", hot);
    else glass(at, size, node.hub ? "hub" : shape, shape, hot);
    const hitShape =
      !spatial && kind === "circle"
        ? "cylinder"
        : !spatial && kind === "diamond"
          ? "lozenge"
          : shape;
    volumes.push({
      at: place(at),
      size: mul(size, scale),
      shape: hitShape,
      viewId: id,
      nodeId: node.id,
      action: `graph:${id}:${node.id}`,
      tip: node.label,
    });
    if (!spatial) {
      label(
        node.label,
        add(at, [0, 0.55, 0.18]),
        w - 0.14,
        0.54,
        hot ? "#ffedbf" : "#f1ffff",
        0.99,
      );
      continue;
    }
    if (hot) brackets(mesh, at, size);
    if (boxes.length) {
      const front = add(at, [0, 0, d / 2 + 0.065]);
      if (node.hub)
        symbol(mesh, add(front, [0, 0.34, 0]), node.label, false, color, 1.84);
      const icon = store && node.plaque;
      if (icon)
        symbol(
          mesh,
          add(front, [-w / 2 + 0.41, 0, 0]),
          node.label,
          true,
          hot ? gold : ice,
          0.76,
        );
      label(
        node.label,
        add(front, [icon ? 0.31 : 0, node.hub ? -0.72 : 0, 0.019]),
        w - (icon ? 0.9 : node.hub ? 0.54 : 0.3),
        node.hub ? 0.54 : 0.48,
        hot || (selected && neighbors.has(node.id))
          ? "#ffe09b"
          : neighbors.has(node.id)
            ? "#baf5ff"
            : "#f6fbff",
        0.075,
      );
      continue;
    }
    const face = add(at, [store ? 0.46 : 0, store ? 0.24 : 0, d / 2 + 0.055]);
    const icon =
      shape === "box" || store
        ? symbol(
            mesh,
            add(face, store ? [0, 0.37, 0] : [-w / 2 + 0.62, 0, 0]),
            node.label,
            store,
            color,
          )
        : false;
    const dx = icon && !store ? 0.5 : 0;
    label(
      node.label,
      add(face, [dx, store ? -0.49 : 0, 0.04]),
      w - 2 * dx - 0.2,
      store ? 0.47 : 0.54,
      hot ? "#ffedbf" : "#f1ffff",
      0.1,
    );
  }
  if (!bundled)
    for (const {
      source,
      target,
      path,
      arrow,
      dotted,
      label: caption,
      labelAt,
    } of selected ? [selected] : paths) {
      const hot = source === focus || target === focus;
      const color = hot ? gold : ice;
      cable(mesh, path, dotted ? mul(color, 0.76) : color, dotted, arrow);
      if (
        path.length === 2 &&
        path[0][0] === path[1][0] &&
        path[0][2] === path[1][2] &&
        [source, target].every((id) =>
          nodes.some((n) => n.id === id && n.kind === "cylinder" && !n.plaque),
        )
      ) {
        glass(
          mul(add(path[0], path[1]), 0.5),
          [0.76, Math.abs(path[1][1] - path[0][1]), 0.76],
          "sleeve",
          "cylinder",
        );
      }
      for (const endpoint of [path[0], path[path.length - 1]])
        glass(endpoint, [0.235, 0.235, 0.235], "port", "box", hot);
      if (caption && !selected)
        label(caption, labelAt, 3.2, 0.43, hot ? "#ffde8a" : "#cfffff", 0.26);
    }
  mesh.flush();
  const glassMeshes = Array.from(skins, ([form, batch]) => {
    batch.flush();
    return batch.batches.map((data, index) => ({ form, index, data }));
  }).flat();
  return {
    id,
    meshes: mesh.batches,
    glassMeshes,
    labels,
    volumes,
    layers,
    bundled,
    connections,
  };
}
