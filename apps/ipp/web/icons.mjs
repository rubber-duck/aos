// The icons of the interface, bent like the tubes of a neon sign: one even line
// with round ends and round corners. What says most about it is filled with gas.
//
// One drawing serves every picture: `iconFont` packs them for IPP's canvases,
// where a finish such as "closeIcon" selects one, and `iconSvg` draws them on
// pages. Coordinates are pixels of an icon that is 24 wide and high, y down. At that size
// every straight line covers whole pixels.

const size = 24;
const usual = 2;
// How strongly gas that only fills a shape shows on a page, and on a canvas of
// IPP, which mixes light and not sRGB values.
const gas = 0.26;
export const gasLight = 0.09;
// The glow around the tube of a button's icon: how much wider than the tube each
// of these is, and how much light it adds.
export const glows = Object.freeze([
  [1, 0.14],
  [2, 0.09],
  [3.2, 0.065],
  [4.6, 0.045],
  [6.2, 0.03],
  [8.2, 0.02],
]);

// Points on a circle from one angle to another, in degrees clockwise from the
// right. The steps are too small to see.
function arc(x, y, radius, from, to) {
  const steps = Math.ceil(Math.abs(to - from) / 12);
  return Array.from({ length: steps + 1 }, (_, i) => {
    const angle = ((from + ((to - from) * i) / steps) * Math.PI) / 180;
    return [x + radius * Math.cos(angle), y + radius * Math.sin(angle)];
  });
}
// A curve from `from` to `to` that leaves and arrives toward `by`.
function curve(from, by, to, steps = 14) {
  return Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps;
    return [0, 1].map(
      (n) => (1 - t) ** 2 * from[n] + 2 * t * (1 - t) * by[n] + t ** 2 * to[n],
    );
  });
}
// Bends the corners of a line, or of a closed shape, as far as its sides allow.
function bent(points, radius, closed) {
  const n = points.length;
  const turns = points.flatMap((by, i) => {
    if (!closed && (i === 0 || i === n - 1)) return [by];
    const toward = (to) => {
      const length = Math.hypot(to[0] - by[0], to[1] - by[1]);
      const part = Math.min(radius, length / 2) / length;
      return [0, 1].map((k) => by[k] + (to[k] - by[k]) * part);
    };
    const [from, to] = [points[(i + n - 1) % n], points[(i + 1) % n]];
    return curve(toward(from), by, toward(to), 5);
  });
  // Two bends can meet in the middle of a short side.
  return clean(closed ? [turns.at(-1), ...turns] : turns).slice(closed ? 1 : 0);
}
const clean = (points) =>
  points.filter(
    ([x, y], i) =>
      !i || Math.hypot(x - points[i - 1][0], y - points[i - 1][1]) > 1e-6,
  );

// Points as in an SVG. A line, and a shape that goes clockwise around what it
// holds. Their corners are `radius` wide.
const points = (text) =>
  text.split(", ").map((point) => point.split(" ").map(Number));
const line = (text, radius = 0) =>
  radius ? bent(points(text), radius) : points(text);
const shape = (text, radius = 0) =>
  radius ? bent(points(text), radius, true) : points(text);
const box = (x, y, width, height, radius = 0) =>
  shape(
    `${x} ${y}, ${x + width} ${y}, ${x + width} ${y + height}, ${x} ${y + height}`,
    radius,
  );
const ring = (x, y, radius) => arc(x, y, radius, 0, 348);

// `lines` are open and `shapes` closed tubes. Shapes hold a little gas, and
// `solids` are full of it.
const cup = [arc(12, 11, 7, 0, 180), line("12 18, 12 21"), line("8 21, 16 21")];
const microphone = {
  shapes: [[...arc(12, 6, 3, 180, 360), ...arc(12, 11, 3, 0, 180)]],
  lines: cup,
};
const drawings = {
  back: { lines: [line("15 6, 9 12, 15 18")] },
  next: { lines: [line("9 6, 15 12, 9 18")] },
  expand: { lines: [line("6 9, 12 15, 18 9")] },
  collapse: { lines: [line("6 15, 12 9, 18 15")] },
  // Blocks of code that close to one line, and open again.
  fold: { lines: [line("6 4, 12 10, 18 4"), line("6 20, 12 14, 18 20")] },
  unfold: { lines: [line("6 9, 12 3, 18 9"), line("6 15, 12 21, 18 15")] },
  // A window with others at its sides.
  panels: {
    shapes: [box(3, 5, 18, 14, 3)],
    lines: [line("8 5, 8 19"), line("16 5, 16 19")],
    solids: [box(11, 8, 2, 8, 1)],
  },
  // One thing that leads to two others.
  flow: {
    solids: [ring(6, 6, 3.6)],
    shapes: [ring(18, 6, 3), ring(18, 18, 3)],
    lines: [line("6 6, 15 6"), line("6 6, 6 18, 15 18", 5)],
  },
  down: { lines: [line("12 4, 12 19"), line("6 13, 12 19, 18 13")] },
  send: { lines: [line("4 12, 19 12"), line("13 6, 19 12, 13 18")] },
  // A square, as on any player. It ends what runs now.
  stop: { shapes: [box(5, 5, 14, 14, 3)], solids: [box(9, 9, 6, 6, 1)] },
  close: { lines: [line("6 6, 18 18"), line("18 6, 6 18")] },
  check: { lines: [line("4.5 12.5, 10 18, 19.5 7")] },
  history: {
    lines: [6, 12, 18].map((y) => line(`9 ${y}, ${y === 18 ? 16 : 20} ${y}`)),
    solids: [6, 12, 18].map((y) => ring(4.5, y, 1.5)),
  },
  write: {
    shapes: [shape("16 4, 20 8, 9 19, 4 20, 5 15", 1.5)],
    lines: [line("13 7, 17 11")],
  },
  // One tube that is bent three times.
  attach: {
    lines: [
      [
        [19, 9],
        ...arc(12, 14, 7, 0, 180),
        ...arc(10, 8, 5, 180, 360),
        ...arc(12, 14, 3, 0, 180),
        [9, 9],
      ],
    ],
  },
  refresh: {
    lines: [arc(12, 12, 7.5, 28, 330), line("19 3, 19 8, 14 8")],
  },
  // Something is not as it should be. A warning has no light of its own.
  warning: {
    shapes: [shape("12 2.5, 22 20, 2 20", 4)],
    lines: [line("12 9, 12 13")],
    solids: [ring(12, 16.6, 1.3)],
  },
  // A lamp that hangs over what it lights.
  light: {
    shapes: [shape("9 6, 15 6, 19 13, 5 13", 2)],
    lines: [
      line("12 2, 12 6"),
      line("12 17, 12 21"),
      line("6 17, 4 20"),
      line("18 17, 20 20"),
    ],
  },
  // A lighthouse: only what matters shines in the dark.
  beacon: {
    shapes: [shape("9 21, 10 11, 14 11, 15 21", 1)],
    lines: [
      line("9 11, 9 6, 12 3.5, 15 6, 15 11", 1),
      line("6 7, 2 6"),
      line("6 10, 2 11"),
      line("18 7, 22 6"),
      line("18 10, 22 11"),
    ],
  },
  shield: {
    shapes: [
      [
        ...bent(points("4.5 11, 4.5 5.5, 12 3, 19.5 5.5, 19.5 11"), 2.5),
        ...curve([19.5, 11], [19.5, 18], [12, 21]).slice(1),
        ...curve([12, 21], [4.5, 18], [4.5, 11]).slice(1, -1),
      ],
    ],
    lines: [line("12 11, 12 15")],
    solids: [ring(12, 10, 2)],
  },
  bell: {
    shapes: [
      bent(
        [[4, 17], [6, 14], ...arc(12, 10, 6, 180, 360), [18, 14], [20, 17]],
        1.5,
        true,
      ),
    ],
    lines: [line("12 2, 12 4"), arc(12, 18.8, 2.4, 25, 155)],
  },
  // A cube, as every floor in the World is built from.
  views: {
    shapes: [shape("12 3, 20 7.5, 20 16.5, 12 21, 4 16.5, 4 7.5", 2)],
    lines: [line("4.8 8, 12 12, 19.2 8"), line("12 12, 12 20")],
  },
  mic: microphone,
  // The same with a line through it.
  muted: { ...microphone, lines: [...cup, line("3.5 3.5, 20.5 20.5")] },
  eye: {
    shapes: [
      [
        ...curve([2, 12], [12, 0.5], [22, 12]),
        ...curve([22, 12], [12, 23.5], [2, 12]).slice(1, -1),
      ],
    ],
    solids: [ring(12, 12, 2.8)],
  },
  search: { shapes: [ring(10, 10, 6.5)], lines: [line("15 15, 21 21")] },
  // Something that is said about code.
  comment: {
    shapes: [shape("3 3, 21 3, 21 16, 12 16, 7 20.5, 7 16, 3 16", 2.5)],
    lines: [line("7 8, 17 8"), line("7 12, 12 12")],
  },
  // A root with branches: the files of a project.
  tree: {
    solids: [box(2, 2, 9, 5, 1.5), ring(17, 11, 2.6), ring(17, 19, 2.6)],
    lines: [line("5 6, 5 19, 16 19", 4), line("5 11, 16 11")],
  },
};

// The icons of a tree of files: folders, kinds of files and symbols of code.
// They stand beside names and are 18 pixels wide there, so this is their grid. A
// line is one of its pixels wide, and covers whole ones when it lies on a half.
const grid = 18;
const mirrored = (points) => points.map(([x, y]) => [grid - x, y]).reverse();
// A part of a circle that is seen from above, such as the rim of a drum.
const rim = (x, y, width, height, from, to) =>
  arc(0, 0, 1, from, to).map(([a, b]) => [x + width * a, y + height * b]);
// A wheel with teeth, clockwise from the top.
const gear = (inner, outer, teeth) =>
  Array.from({ length: teeth }, (_, i) =>
    [
      [inner, -1.5],
      [outer, -1.2],
      [outer, 1.2],
      [inner, 1.5],
    ].map(([y, x]) => {
      const angle = (i * 2 * Math.PI) / teeth;
      const [c, s] = [Math.cos(angle), Math.sin(angle)];
      return [9 + x * c + y * s, 9 + x * s - y * c];
    }),
  ).flat();
const sheet = shape("3.5 16.5, 3.5 1.5, 10.5 1.5, 14.5 5.5, 14.5 16.5", 1.6);
const chevron = line("5.3 4.7, 1 9, 5.3 13.3");
const brace = line(
  "6.5 2.5, 4.5 2.5, 4.5 7, 2.5 9, 4.5 11, 4.5 15.5, 6.5 15.5",
  1.5,
);
const kinds = {
  // A closed folder has the most light, so that the order of the tree stands out
  // from its files.
  folder: {
    shapes: [box(1.5, 6.5, 15, 9, 1.6)],
    solids: [shape("1 2, 7 2, 9 4, 17 4, 17 7.4, 1 7.4", 1.2)],
  },
  folderOpen: {
    lines: [line("1.5 15, 1.5 3.5, 6.8 3.5, 8.8 5.5, 14.5 5.5, 14.5 8", 1.4)],
    shapes: [shape("4.2 8.5, 17.2 8.5, 14.5 15.5, 1.5 15.5", 1.2)],
  },
  file: { shapes: [sheet] },
  text: {
    shapes: [sheet],
    lines: [
      line("6.5 7.5, 11.5 7.5"),
      line("6.5 10.5, 11.5 10.5"),
      line("6.5 13.5, 9.5 13.5"),
    ],
  },
  markdown: {
    lines: [
      line("1.5 13.5, 1.5 4.5, 5 8.5, 8.5 4.5, 8.5 13.5", 0.8),
      line("13.5 4.5, 13.5 13"),
      line("10.5 10.3, 13.5 13.3, 16.5 10.3"),
    ],
  },
  // Languages that are known by letters. The tile around them differs too,
  // because letters alone are hard to tell apart in a long list.
  typescript: {
    shapes: [box(1.5, 1.5, 15, 15, 2.5)],
    lines: [
      line("4.5 6.5, 8.5 6.5"),
      line("6.5 6.5, 6.5 14"),
      line(
        "14.5 6.5, 10.5 6.5, 10.5 10.5, 14.5 10.5, 14.5 14.5, 10.5 14.5",
        1.2,
      ),
    ],
  },
  javascript: {
    shapes: [shape("9 0.9, 16.5 5, 16.5 13, 9 17.1, 1.5 13, 1.5 5", 2)],
    lines: [
      line("7.5 5.5, 7.5 12.5, 4.5 12.5, 4.5 10.5", 1.2),
      line("13.5 5.5, 10.5 5.5, 10.5 8.5, 13.5 8.5, 13.5 12.5, 10.5 12.5", 1.2),
    ],
  },
  component: {
    lines: [chevron, mirrored(chevron)],
    solids: [shape("9 5.6, 12.4 9, 9 12.4, 5.6 9", 0.8)],
  },
  rust: {
    shapes: [bent(gear(5.4, 7.7, 8), 0.8, true)],
    lines: [
      line("7.5 12, 7.5 6.5, 10.5 6.5, 10.5 9.5, 7.5 9.5", 1.1),
      line("8.9 9.5, 11 12"),
    ],
  },
  python: {
    shapes: [ring(9, 9, 7.8)],
    lines: [
      line("4.5 13, 4.5 5.5, 7.5 5.5, 7.5 9.5, 4.5 9.5", 1.2),
      line("10.5 5.5, 10.5 9.5, 13.5 9.5", 1.2),
      line("13.5 5.5, 13.5 13.5, 10.5 13.5", 1.2),
    ],
  },
  code: { lines: [chevron, mirrored(chevron), line("10.6 3.2, 7.4 14.8")] },
  data: {
    lines: [brace, mirrored(brace)],
    solids: [ring(9, 7, 1.1), ring(9, 11, 1.1)],
  },
  settings: {
    lines: [3.5, 8.5, 13.5].map((y) => line(`1.5 ${y}, 16.5 ${y}`)),
    solids: [ring(12.5, 3.5, 1.9), ring(5, 8.5, 1.9), ring(9.5, 13.5, 1.9)],
  },
  web: {
    shapes: [ring(8.5, 8.5, 7)],
    lines: [line("1.5 8.5, 15.5 8.5"), rim(8.5, 8.5, 3, 7, 0, 360)],
  },
  styles: {
    lines: [
      line("7.6 2, 5.4 16"),
      line("12.6 2, 10.4 16"),
      line("2.5 6.5, 16 6.5"),
      line("2 11.5, 15.5 11.5"),
    ],
  },
  shell: { lines: [line("2 4, 7 9, 2 14")], solids: [box(9, 13, 7, 2, 1)] },
  test: {
    shapes: [
      shape("7.5 2, 10.5 2, 10.5 6.5, 15.5 16.5, 2.5 16.5, 7.5 6.5", 1.6),
    ],
    lines: [line("5.5 1.5, 12.5 1.5")],
    solids: [shape("5 11.6, 13 11.6, 14.9 15.7, 3.1 15.7", 0.8)],
  },
  package: {
    shapes: [
      box(1.5, 6.5, 15, 10, 1.4),
      shape("4.5 1.5, 13.5 1.5, 16.5 6.5, 1.5 6.5", 1),
    ],
    solids: [box(8, 2, 2, 8, 0.8)],
  },
  archive: {
    shapes: [box(2.5, 6.5, 13, 9, 1.4), box(1.5, 2.5, 15, 4, 1.2)],
    solids: [box(6.5, 9, 5, 2, 1)],
  },
  lock: {
    shapes: [box(3.5, 8.5, 11, 8, 1.8)],
    lines: [[[5.5, 8], ...arc(9, 5, 3.5, 180, 360), [12.5, 8]]],
    solids: [box(8, 11, 2, 3, 1)],
  },
  git: {
    lines: [line("4.5 4, 4.5 14"), line("13.5 6, 13.5 10.5, 4.5 10.5", 3)],
    solids: [ring(4.5, 3, 2), ring(4.5, 15, 2), ring(13.5, 5, 2)],
  },
  picture: {
    shapes: [box(1.5, 3.5, 15, 11, 1.8)],
    lines: [line("2 13.5, 6.5 8.5, 10 12, 12 10, 16 13.5", 0.8)],
    solids: [ring(12, 7, 1.3)],
  },
  font: {
    lines: [
      line("4 15.5, 9 3, 14 15.5"),
      line("5.6 11.5, 12.4 11.5"),
      line("2 15.5, 6 15.5"),
      line("12 15.5, 16 15.5"),
    ],
  },
  sound: {
    lines: [
      [1.5, 7.5, 10.5],
      [4.5, 4.5, 13.5],
      [7.5, 6.5, 11.5],
      [10.5, 2.5, 15.5],
      [13.5, 5.5, 12.5],
      [16.5, 7.5, 10.5],
    ].map(([x, from, to]) => line(`${x} ${from}, ${x} ${to}`)),
  },
  video: {
    shapes: [box(1.5, 3.5, 15, 11, 2.2)],
    solids: [shape("7 5.8, 12.6 9, 7 12.2", 0.8)],
  },
  model: {
    shapes: [
      shape("8.5 1, 15.5 4.6, 15.5 12.4, 8.5 16, 1.5 12.4, 1.5 4.6", 1.4),
    ],
    lines: [line("2 4.9, 8.5 8.2, 15 4.9"), line("8.5 8.2, 8.5 15.5")],
  },
  // A ball that light falls on.
  shader: { shapes: [ring(9, 9, 7.5)], solids: [ring(6.5, 6.5, 2)] },
  database: {
    shapes: [
      [...rim(9, 4, 6.5, 2.5, 180, 360), ...rim(9, 14, 6.5, 2.5, 0, 180)],
    ],
    lines: [rim(9, 4, 6.5, 2.5, 180, 0), rim(9, 9, 6.5, 2.5, 180, 0)],
  },
  // Boxes on a ship.
  container: {
    shapes: [
      box(1.5, 9.5, 6, 6, 1.2),
      box(9.5, 9.5, 6, 6, 1.2),
      box(5.5, 1.5, 6, 6, 1.2),
    ],
  },
  licence: {
    shapes: [ring(9, 6, 4.5)],
    lines: [line("6.5 10, 6.5 16, 9 13.5, 11.5 16, 11.5 10")],
    solids: [ring(9, 6, 1.5)],
  },
  key: {
    shapes: [ring(5, 8.5, 3.5)],
    lines: [
      line("8.5 8.5, 16.5 8.5, 16.5 12.5", 1.2),
      line("12.5 8.5, 12.5 11.5"),
    ],
  },
  // A chip: a program that only a machine reads.
  binary: {
    shapes: [box(4.5, 4.5, 9, 9, 1.5)],
    lines: [6.5, 11.5].flatMap((n) => [
      line(`${n} 1.5, ${n} 4`),
      line(`${n} 14, ${n} 16.5`),
      line(`1.5 ${n}, 4 ${n}`),
      line(`14 ${n}, 16.5 ${n}`),
    ]),
    solids: [box(7, 7, 4, 4, 0.8)],
  },
  function: {
    lines: [
      line("13.5 4.5, 13.5 2.5, 9.5 2.5, 9.5 15.5, 5.5 15.5, 5.5 13.5", 1.6),
      line("6.5 8.5, 12.5 8.5"),
    ],
  },
  // A name, and below it what it has and what it does.
  class: {
    shapes: [box(3.5, 1.5, 11, 15, 1.6)],
    lines: [line("4 10.5, 14 10.5")],
    solids: [box(3, 1, 12, 4, 1.4)],
  },
  // Only the corners of a tile: what another thing has to fit into.
  type: {
    lines: [
      line("2.5 5.5, 2.5 2.5, 5.5 2.5", 1.6),
      line("12.5 2.5, 15.5 2.5, 15.5 5.5", 1.6),
      line("15.5 12.5, 15.5 15.5, 12.5 15.5", 1.6),
      line("5.5 15.5, 2.5 15.5, 2.5 12.5", 1.6),
    ],
  },
  // One of several.
  enum: {
    shapes: [
      box(10.5, 2.5, 5, 5, 1.2),
      box(2.5, 10.5, 5, 5, 1.2),
      box(10.5, 10.5, 5, 5, 1.2),
    ],
    solids: [box(2, 2, 6, 6, 1.2)],
  },
  // A tile with something in it.
  value: {
    shapes: [box(3.5, 3.5, 11, 11, 1.8)],
    solids: [box(7, 7, 4, 4, 0.8)],
  },
  // A stack of tiles.
  module: {
    shapes: [shape("9 1.5, 16.5 5.2, 9 9, 1.5 5.2", 1)],
    lines: [
      line("1.5 9.1, 9 12.8, 16.5 9.1"),
      line("1.5 12.6, 9 16.3, 16.5 12.6"),
    ],
  },
  // A piece of a file that has no name.
  lines: {
    lines: [
      line("2.5 2.5, 2.5 14.5"),
      line("5.5 4.5, 13.5 4.5"),
      line("7.5 8.5, 16.5 8.5"),
      line("5.5 12.5, 11.5 12.5"),
    ],
  },
};
// Those of buttons glow. The others are part of a text, like its letters.
const buttons = new Set(Object.keys(drawings));
for (const [name, drawing] of Object.entries(kinds)) {
  const larger = ([part, all]) => [
    part,
    all.map((points) =>
      points.map((point) => point.map((n) => (n * size) / grid)),
    ),
  ];
  drawings[name] = {
    ...Object.fromEntries(Object.entries(drawing).map(larger)),
    weight: size / grid,
  };
}

// One side of a line, `reach` away from it. Outside of a corner it is round.
function side(points, reach, closed) {
  const n = points.length;
  const normal = (i) => {
    const [[ax, ay], [bx, by]] = [points[i], points[(i + 1) % n]];
    const length = Math.hypot(bx - ax, by - ay);
    return [(by - ay) / length, (ax - bx) / length];
  };
  return points.flatMap(([x, y], i) => {
    const after = closed || i < n - 1 ? normal(i) : normal(i - 1);
    const before = closed || i > 0 ? normal((i + n - 1) % n) : after;
    const along = before[0] * after[0] + before[1] * after[1];
    const turn = Math.atan2(before[0] * after[1] - before[1] * after[0], along);
    if (turn > 0.5) return around([x, y], reach, before, turn);
    const far = reach / Math.max(0.3, 1 + along);
    return [
      [x + (before[0] + after[0]) * far, y + (before[1] + after[1]) * far],
    ];
  });
}
/** A part of a circle around `at`, clockwise from the direction `from`. */
function around([x, y], radius, [a, b], turn) {
  const steps = Math.ceil(Math.abs(turn) / 0.42);
  return Array.from({ length: steps + 1 }, (_, i) => {
    const [c, s] = [Math.cos((turn * i) / steps), Math.sin((turn * i) / steps)];
    return [x + radius * (a * c - b * s), y + radius * (a * s + b * c)];
  });
}
/** The outline of a tube with round ends. */
function tube(points, weight) {
  const reach = weight / 2;
  return [points, points.toReversed()].flatMap((way) => {
    const edge = side(way, reach);
    const end = way.at(-1);
    const last = edge.at(-1);
    const from = [0, 1].map((k) => (last[k] - end[k]) / reach);
    return [...edge, ...around(end, reach, from, Math.PI).slice(1, -1)];
  });
}

// The outlines of an icon's tubes, and of the gas in its shapes. All of them run
// the same way round, so that tubes may cross. `more` makes them thicker.
function outlines(drawing, more = 0) {
  const { lines = [], shapes = [], solids = [], weight = usual } = drawing;
  const wide = weight + more;
  const grown = (points) => (more > 0 ? side(points, more / 2, true) : points);
  const bright = [
    ...solids.map(clean).map(grown),
    ...lines.map(clean).map((points) => tube(points, wide)),
  ];
  for (const points of shapes.map(clean))
    bright.push(
      side(points, wide / 2, true),
      side(points.toReversed(), wide / 2, true),
    );
  return [bright, shapes.map(clean)];
}

const names = Object.keys(drawings);
const first = 0xe000;
/** The characters of an icon in `iconFont`: its tubes and its gas, if any. */
export const icons = Object.freeze(
  Object.fromEntries(
    names.map((name, i) => {
      const parts = drawings[name].shapes ? [0, 1] : [0];
      return [
        `${name}Icon`,
        parts.map((part) => String.fromCodePoint(first + i * 2 + part)),
      ];
    }),
  ),
);
/** The characters of the glow around the icon of a button, as in `glows`. */
export const iconGlows = Object.freeze(
  Object.fromEntries(
    [...buttons].map((name, i) => [
      `${name}Icon`,
      glows.map((_, n) =>
        String.fromCodePoint(first + 2 * names.length + i * glows.length + n),
      ),
    ]),
  ),
);

/** All icons as a font in IPP's own format (IPPF 2). */
export function iconFont() {
  const bytes = [];
  const push = (width, set, values) => {
    const view = new DataView(new ArrayBuffer(width * values.length));
    for (const [i, value] of values.entries())
      view[set](i * width, value, true);
    bytes.push(...new Uint8Array(view.buffer));
  };
  const word = (...values) => push(4, "setUint32", values);
  const float = (...values) => push(4, "setFloat32", values);
  const glyphs = [
    [],
    ...names.flatMap((name) => outlines(drawings[name])),
    ...[...buttons].flatMap((name) =>
      glows.map(([more]) => outlines(drawings[name], more)[0]),
    ),
  ];
  bytes.push(...new TextEncoder().encode("IPPF"));
  word(2, size);
  // Ascent, descent and line gap: a line is exactly one icon high.
  float(size, 0, 0);
  // Neither kerning nor ligatures.
  word(glyphs.length, glyphs.length - 1, 0, 0);
  for (const loops of glyphs) {
    const points = loops.map((loop) => loop.map(([x, y]) => [x, size - y]));
    const xs = points.flat().map(([x]) => x);
    const ys = points.flat().map(([, y]) => y);
    float(loops.length ? size : 0, 0);
    if (loops.length)
      float(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys));
    else float(0, 0, 0, 0);
    word(loops.length);
    for (const [start, ...rest] of points) {
      float(...start);
      word(rest.length + 1);
      for (const point of [...rest, start]) {
        word(0);
        float(...point);
      }
    }
  }
  for (let i = 1; i < glyphs.length; i++) word(first + i - 1, i);
  return Uint8Array.from(bytes);
}

/** The outlines of an icon and of its gas, as paths of an SVG. */
export function iconPaths(name) {
  const round = (point) => point.map((n) => +n.toFixed(2)).join(" ");
  return outlines(drawings[name]).map((loops) =>
    loops.map((loop) => `M${loop.map(round).join("L")}Z`).join(""),
  );
}

/** An icon for a page, in the color of the text around it. */
export function iconSvg(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("icon");
  for (const [i, d] of iconPaths(name).entries()) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    if (i) path.setAttribute("opacity", String(gas));
    svg.append(path);
  }
  return svg;
}
