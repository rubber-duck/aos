// The icons of the interface: even lines with square ends and sharp corners,
// like the borders of panels and controls. A closed shape holds dim glass.
//
// One drawing serves both pictures: `iconFont` packs them for IPP's canvases,
// where a finish such as "closeIcon" selects one, and `iconSvg` draws them on
// pages. Coordinates are pixels of an icon that is 24 wide and high, y down. At that size
// every straight line covers whole pixels.

const size = 24;
const usual = 2;
// How strongly the glass shows on a page, and on a canvas of IPP, which mixes
// light and not sRGB values.
const glass = 0.26;
export const glassLight = 0.09;

// Points on a circle from one angle to another, in degrees clockwise from the
// right. The steps are too small to see.
function arc(x, y, radius, from, to) {
  const steps = Math.ceil(Math.abs(to - from) / 9);
  return Array.from({ length: steps + 1 }, (_, i) => {
    const angle = ((from + ((to - from) * i) / steps) * Math.PI) / 180;
    return [x + radius * Math.cos(angle), y + radius * Math.sin(angle)];
  });
}
// A bend from `from` to `to` that leaves and arrives toward `by`.
function bend(from, by, to, steps = 14) {
  return Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps;
    return [0, 1].map(
      (n) => (1 - t) ** 2 * from[n] + 2 * t * (1 - t) * by[n] + t ** 2 * to[n],
    );
  });
}
function turned(points, degrees) {
  const angle = (degrees * Math.PI) / 180;
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  return points.map(([x, y]) => [
    12 + (x - 12) * c - (y - 12) * s,
    12 + (x - 12) * s + (y - 12) * c,
  ]);
}

// Points as in an SVG, and a rectangle. Both go clockwise around a closed shape.
const path = (points) =>
  points.split(", ").map((point) => point.split(" ").map(Number));
const box = (x, y, width, height) => [
  [x, y],
  [x + width, y],
  [x + width, y + height],
  [x, y + height],
];

// `lines` are open, `shapes` closed with glass inside, `solids` filled.
const drawings = {
  back: {
    lines: [
      [
        [15, 5.5],
        [8.5, 12],
        [15, 18.5],
      ],
    ],
  },
  next: {
    lines: [
      [
        [9, 5.5],
        [15.5, 12],
        [9, 18.5],
      ],
    ],
  },
  expand: {
    lines: [
      [
        [5.5, 9],
        [12, 15.5],
        [18.5, 9],
      ],
    ],
  },
  collapse: {
    lines: [
      [
        [5.5, 15],
        [12, 8.5],
        [18.5, 15],
      ],
    ],
  },
  // Blocks of code that close to one line, and open again.
  fold: {
    lines: [
      [
        [6, 3.5],
        [12, 9.5],
        [18, 3.5],
      ],
      [
        [6, 20.5],
        [12, 14.5],
        [18, 20.5],
      ],
    ],
  },
  unfold: {
    lines: [
      [
        [6, 9.5],
        [12, 3.5],
        [18, 9.5],
      ],
      [
        [6, 14.5],
        [12, 20.5],
        [18, 14.5],
      ],
    ],
  },
  // A window with others at its sides.
  panels: {
    shapes: [
      [
        [3, 5],
        [21, 5],
        [21, 19],
        [3, 19],
      ],
    ],
    lines: [
      [
        [8, 5],
        [8, 19],
      ],
      [
        [16, 5],
        [16, 19],
      ],
    ],
  },
  // One thing that leads to two others.
  flow: {
    shapes: [
      [
        [3, 4],
        [10, 4],
        [10, 10],
        [3, 10],
      ],
      [
        [15, 4],
        [22, 4],
        [22, 10],
        [15, 10],
      ],
      [
        [15, 15],
        [22, 15],
        [22, 21],
        [15, 21],
      ],
    ],
    lines: [
      [
        [10, 7],
        [15, 7],
      ],
      [
        [6.5, 10],
        [6.5, 18],
        [15, 18],
      ],
    ],
  },
  down: {
    lines: [
      [
        [12, 4],
        [12, 19],
      ],
      [
        [5.5, 13],
        [12, 19.5],
        [18.5, 13],
      ],
    ],
  },
  send: {
    lines: [
      [
        [4, 12],
        [19, 12],
      ],
      [
        [13, 5.5],
        [19.5, 12],
        [13, 18.5],
      ],
    ],
  },
  // A square, as on any player. It ends what runs now.
  stop: {
    shapes: [
      [
        [6, 6],
        [18, 6],
        [18, 18],
        [6, 18],
      ],
    ],
  },
  close: {
    lines: [
      [
        [6, 6],
        [18, 18],
      ],
      [
        [18, 6],
        [6, 18],
      ],
    ],
  },
  check: {
    lines: [
      [
        [4.5, 12],
        [10, 17.5],
        [20, 7.5],
      ],
    ],
  },
  history: {
    lines: [6, 12, 18].flatMap((y) => [
      [
        [3, y],
        [5, y],
      ],
      [
        [8, y],
        [y === 18 ? 16 : 21, y],
      ],
    ]),
  },
  write: {
    shapes: [
      [
        [16, 4],
        [20, 8],
        [9, 19],
        [4, 20],
        [5, 15],
      ],
    ],
    lines: [
      [
        [13, 7],
        [17, 11],
      ],
    ],
  },
  attach: {
    lines: [
      turned(
        [
          [17, 7],
          ...arc(12, 16, 5, 0, 180),
          ...arc(10.5, 5.5, 3.5, 180, 360),
          ...arc(12, 15.5, 2, 0, 180),
          [10, 8],
        ],
        40,
      ),
    ],
  },
  refresh: {
    lines: [
      arc(12, 12, 7.5, 25, 332),
      [
        [19.5, 3],
        [19.5, 8.5],
        [14, 8.5],
      ],
    ],
  },
  // Something is not as it should be. A warning has no light of its own.
  warning: {
    shapes: [
      [
        [12, 3.5],
        [21.5, 20],
        [2.5, 20],
      ],
    ],
    lines: [
      [
        [12, 9],
        [12, 14.5],
      ],
      [
        [12, 16],
        [12, 18],
      ],
    ],
  },
  shield: {
    shapes: [
      [
        [12, 3],
        [19.5, 5.5],
        ...bend([19.5, 11], [19.5, 18], [12, 21]),
        ...bend([12, 21], [4.5, 18], [4.5, 11]).slice(1),
        [4.5, 5.5],
      ],
    ],
    solids: [
      arc(12, 10.2, 1.9, 0, 351),
      [
        [11, 11],
        [13, 11],
        [13, 15.5],
        [11, 15.5],
      ],
    ],
  },
  bell: {
    shapes: [
      [[4.5, 17], [7, 14], ...arc(12, 10, 5, 180, 360), [17, 14], [19.5, 17]],
    ],
    lines: [
      [
        [12, 2],
        [12, 5],
      ],
      [
        [9, 21],
        [15, 21],
      ],
    ],
  },
  // A cube, as every floor in the World is built from.
  views: {
    shapes: [
      [
        [12, 3],
        [20, 7.5],
        [20, 16.5],
        [12, 21],
        [4, 16.5],
        [4, 7.5],
      ],
    ],
    lines: [
      [
        [4, 7.5],
        [12, 12],
        [20, 7.5],
      ],
      [
        [12, 12],
        [12, 21],
      ],
    ],
  },
  mic: {
    shapes: [[...arc(12, 6, 3, 180, 360), ...arc(12, 11, 3, 0, 180)]],
    lines: [
      arc(12, 11, 7, 0, 180),
      [
        [12, 18],
        [12, 21],
      ],
      [
        [8, 21],
        [16, 21],
      ],
    ],
  },
  // The same with a line through it.
  muted: {
    shapes: [[...arc(12, 6, 3, 180, 360), ...arc(12, 11, 3, 0, 180)]],
    lines: [
      arc(12, 11, 7, 0, 180),
      [
        [12, 18],
        [12, 21],
      ],
      [
        [8, 21],
        [16, 21],
      ],
      [
        [3.5, 3.5],
        [20.5, 20.5],
      ],
    ],
  },
  eye: {
    shapes: [
      [
        ...bend([2.5, 12], [12, 0.5], [21.5, 12]),
        ...bend([21.5, 12], [12, 23.5], [2.5, 12]).slice(1, -1),
      ],
    ],
    solids: [arc(12, 12, 2.6, 0, 351)],
  },
  search: {
    shapes: [arc(10, 10, 7, 0, 351)],
    lines: [path("15 15, 21.3 21.3")],
  },
  // Something that is said about code.
  comment: {
    shapes: [path("3 3, 21 3, 21 15, 12 15, 7 20, 7 15, 3 15")],
    lines: [path("7 7, 17 7"), path("7 11, 13 11")],
  },
  // A root with branches: the files of a project.
  tree: {
    lines: [path("5 7, 5 19, 13 19"), path("5 11, 13 11")],
    solids: [box(2, 2, 9, 5), box(13, 9, 9, 4), box(13, 17, 9, 4)],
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
      [outer, -1.5],
      [outer, 1.5],
      [inner, 1.5],
    ].map(([y, x]) => {
      const angle = (i * 2 * Math.PI) / teeth;
      const [c, s] = [Math.cos(angle), Math.sin(angle)];
      return [9 + x * c + y * s, 9 + x * s - y * c];
    }),
  ).flat();
const sheet = path("3.5 16.5, 3.5 1.5, 10.5 1.5, 14.5 5.5, 14.5 16.5");
const chevron = path("5.3 4.7, 1 9, 5.3 13.3");
const brace = path(
  "6.5 2.5, 4.5 2.5, 4.5 7, 2.5 9, 4.5 11, 4.5 15.5, 6.5 15.5",
);
const kinds = {
  // A closed folder has the most light, so that the order of the tree stands out
  // from its files.
  folder: {
    shapes: [box(1.5, 6.5, 15, 9)],
    solids: [path("1 2, 7 2, 9 4, 17 4, 17 7, 1 7")],
  },
  folderOpen: {
    lines: [path("1.5 15.5, 1.5 3.5, 6.8 3.5, 8.8 5.5, 14.5 5.5, 14.5 8")],
    shapes: [path("4.2 8.5, 17.2 8.5, 14.5 15.5, 1.5 15.5")],
  },
  file: { shapes: [sheet] },
  text: {
    shapes: [sheet],
    lines: [
      path("6 7.5, 12 7.5"),
      path("6 10.5, 12 10.5"),
      path("6 13.5, 10 13.5"),
    ],
  },
  markdown: {
    lines: [
      path("1.5 14, 1.5 4.7, 5 8.7, 8.5 4.7, 8.5 14"),
      path("13.5 4, 13.5 13"),
      path("10.3 10.3, 13.5 13.5, 16.7 10.3"),
    ],
  },
  // Languages that are known by letters. The tile around them differs too,
  // because letters alone are hard to tell apart in a long list.
  typescript: {
    shapes: [box(1.5, 1.5, 15, 15)],
    lines: [
      path("4 6.5, 9 6.5"),
      path("6.5 6.5, 6.5 15"),
      path("15 6.5, 10.5 6.5, 10.5 10.5, 14.5 10.5, 14.5 14.5, 10 14.5"),
    ],
  },
  javascript: {
    shapes: [path("9 0.9, 16.5 5, 16.5 13, 9 17.1, 1.5 13, 1.5 5")],
    lines: [
      path("7.5 5, 7.5 12.5, 4.5 12.5, 4.5 10"),
      path("14 5.5, 10.5 5.5, 10.5 8.5, 13.5 8.5, 13.5 12.5, 10 12.5"),
    ],
  },
  component: {
    lines: [chevron, mirrored(chevron)],
    solids: [path("9 5.8, 12.2 9, 9 12.2, 5.8 9")],
  },
  rust: {
    shapes: [gear(5.5, 7.5, 8)],
    lines: [
      path("7.5 12, 7.5 6.5, 10.5 6.5, 10.5 9.5, 7.5 9.5"),
      path("8.9 9.5, 11 12"),
    ],
  },
  python: {
    shapes: [arc(9, 9, 7.8, 0, 351)],
    lines: [
      path("4.5 13, 4.5 5.5, 7.5 5.5, 7.5 9.5, 4.5 9.5"),
      path("10.5 5, 10.5 9.5, 13.5 9.5"),
      path("13.5 5, 13.5 13.5, 10 13.5"),
    ],
  },
  code: { lines: [chevron, mirrored(chevron), path("10.6 3, 7.4 15")] },
  data: {
    lines: [brace, mirrored(brace)],
    solids: [box(8, 6, 2, 2), box(8, 10, 2, 2)],
  },
  settings: {
    lines: [
      path("1 3.5, 17 3.5"),
      path("1 8.5, 17 8.5"),
      path("1 13.5, 17 13.5"),
    ],
    solids: [box(11, 2, 3, 3), box(3, 7, 3, 3), box(8, 12, 3, 3)],
  },
  web: {
    shapes: [arc(8.5, 8.5, 7, 0, 351)],
    lines: [path("1.5 8.5, 15.5 8.5"), rim(8.5, 8.5, 3, 7, 0, 360)],
  },
  styles: {
    lines: [
      path("7.6 2, 5.4 16"),
      path("12.6 2, 10.4 16"),
      path("2.5 6.5, 16 6.5"),
      path("2 11.5, 15.5 11.5"),
    ],
  },
  shell: { lines: [path("2 4, 7 9, 2 14")], solids: [box(9, 13, 7, 2)] },
  test: {
    shapes: [path("7.5 2, 10.5 2, 10.5 6.5, 15.5 16.5, 2.5 16.5, 7.5 6.5")],
    lines: [path("5 1.5, 13 1.5")],
    solids: [path("4.75 12, 13.25 12, 15.25 16, 2.75 16")],
  },
  package: {
    shapes: [
      box(1.5, 6.5, 15, 10),
      path("4.5 1.5, 13.5 1.5, 16.5 6.5, 1.5 6.5"),
    ],
    solids: [box(8, 2, 2, 9)],
  },
  archive: {
    shapes: [box(2.5, 6.5, 13, 9), box(1.5, 2.5, 15, 4)],
    solids: [box(7, 9, 4, 2)],
  },
  lock: {
    shapes: [box(3.5, 8.5, 11, 8)],
    lines: [[[5.5, 8], ...arc(9, 5, 3.5, 180, 360), [12.5, 8]]],
    solids: [box(8, 11, 2, 3)],
  },
  git: {
    lines: [path("4.5 4, 4.5 14"), path("13.5 7, 13.5 10.5, 4.5 10.5")],
    solids: [box(3, 1, 3, 3), box(3, 14, 3, 3), box(12, 4, 3, 3)],
  },
  picture: {
    shapes: [box(1.5, 3.5, 15, 11)],
    lines: [path("1.5 14, 6.5 8.5, 10 12, 12 10, 16.5 14")],
    solids: [box(11, 6, 2, 2)],
  },
  font: {
    lines: [
      path("4 15.5, 9 3, 14 15.5"),
      path("5.6 11.5, 12.4 11.5"),
      path("1.5 15.5, 6.5 15.5"),
      path("11.5 15.5, 16.5 15.5"),
    ],
  },
  sound: {
    lines: [
      path("1.5 7, 1.5 11"),
      path("4.5 4, 4.5 14"),
      path("7.5 6, 7.5 12"),
      path("10.5 2, 10.5 16"),
      path("13.5 5, 13.5 13"),
      path("16.5 7, 16.5 11"),
    ],
  },
  video: {
    shapes: [box(1.5, 3.5, 15, 11)],
    solids: [path("7 6, 12.5 9, 7 12")],
  },
  model: {
    shapes: [path("8.5 1, 15.5 4.6, 15.5 12.4, 8.5 16, 1.5 12.4, 1.5 4.6")],
    lines: [path("1.5 4.6, 8.5 8.2, 15.5 4.6"), path("8.5 8.2, 8.5 16")],
  },
  // A ball that light falls on.
  shader: {
    shapes: [arc(9, 9, 7.5, 0, 351)],
    solids: [arc(6.5, 6.5, 2, 0, 351)],
  },
  database: {
    shapes: [
      [...rim(9, 4, 6.5, 2.5, 180, 360), ...rim(9, 14, 6.5, 2.5, 0, 180)],
    ],
    lines: [rim(9, 4, 6.5, 2.5, 180, 0), rim(9, 9, 6.5, 2.5, 180, 0)],
  },
  // Boxes on a ship.
  container: {
    shapes: [box(1.5, 9.5, 6, 6), box(9.5, 9.5, 6, 6), box(5.5, 1.5, 6, 6)],
  },
  licence: {
    shapes: [arc(9, 6, 4.5, 0, 351)],
    lines: [path("6.5 9.5, 6.5 16, 9 13.5, 11.5 16, 11.5 9.5")],
  },
  key: {
    shapes: [arc(5, 8.5, 3.5, 0, 351)],
    lines: [
      path("8.5 8.5, 17 8.5"),
      path("12.5 8.5, 12.5 12"),
      path("16.5 8.5, 16.5 13"),
    ],
  },
  // A chip: a program that only a machine reads.
  binary: {
    shapes: [box(4.5, 4.5, 9, 9)],
    lines: [6.5, 11.5].flatMap((n) => [
      path(`${n} 1, ${n} 4`),
      path(`${n} 14, ${n} 17`),
      path(`1 ${n}, 4 ${n}`),
      path(`14 ${n}, 17 ${n}`),
    ]),
    solids: [box(7, 7, 4, 4)],
  },
  function: {
    lines: [
      path("13.5 5, 13.5 2.5, 9.5 2.5, 9.5 15.5, 5.5 15.5, 5.5 13"),
      path("6 8.5, 13 8.5"),
    ],
  },
  // A name, and below it what it has and what it does.
  class: {
    shapes: [box(3.5, 1.5, 11, 15)],
    lines: [path("4 10.5, 14 10.5")],
    solids: [box(3, 1, 12, 4)],
  },
  // Only the corners of a tile: what another thing has to fit into.
  type: {
    lines: [
      path("2.5 6, 2.5 2.5, 6 2.5"),
      path("12 2.5, 15.5 2.5, 15.5 6"),
      path("15.5 12, 15.5 15.5, 12 15.5"),
      path("6 15.5, 2.5 15.5, 2.5 12"),
    ],
  },
  // One of several.
  enum: {
    shapes: [box(10.5, 2.5, 5, 5), box(2.5, 10.5, 5, 5), box(10.5, 10.5, 5, 5)],
    solids: [box(2, 2, 6, 6)],
  },
  // A tile with something in it.
  value: { shapes: [box(3.5, 3.5, 11, 11)], solids: [box(7, 7, 4, 4)] },
  // A stack of tiles.
  module: {
    shapes: [path("9 1.5, 16.5 5.2, 9 9, 1.5 5.2")],
    lines: [path("1.2 9, 9 12.8, 16.8 9"), path("1.2 12.5, 9 16.3, 16.8 12.5")],
  },
  // A piece of a file that has no name.
  lines: {
    lines: [
      path("2.5 2, 2.5 15"),
      path("5 4.5, 14 4.5"),
      path("7 8.5, 17 8.5"),
      path("5 12.5, 12 12.5"),
    ],
  },
};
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

// One side of a line at half its weight. Corners stay sharp.
function side(points, weight, closed) {
  const n = points.length;
  const normal = (i) => {
    const [[ax, ay], [bx, by]] = [points[i], points[(i + 1) % n]];
    const length = Math.hypot(bx - ax, by - ay);
    return [(by - ay) / length, (ax - bx) / length];
  };
  return points.map(([x, y], i) => {
    const after = closed || i < n - 1 ? normal(i) : normal(i - 1);
    const before = closed || i > 0 ? normal((i + n - 1) % n) : after;
    const reach =
      weight / 2 / (1 + before[0] * after[0] + before[1] * after[1]);
    return [
      x + (before[0] + after[0]) * reach,
      y + (before[1] + after[1]) * reach,
    ];
  });
}
const clean = (points) =>
  points.filter(
    ([x, y], i) =>
      !i || Math.hypot(x - points[i - 1][0], y - points[i - 1][1]) > 1e-6,
  );

// The outlines of an icon's lines, and of its glass. All of them run the same
// way round, so that lines may cross.
function outlines(drawing) {
  const { lines = [], shapes = [], solids = [], weight = usual } = drawing;
  const bright = [...solids];
  for (const line of lines.map(clean))
    bright.push([...side(line, weight), ...side(line.toReversed(), weight)]);
  for (const shape of shapes.map(clean))
    bright.push(
      side(shape, weight, true),
      side(shape.toReversed(), weight, true),
    );
  return [bright, shapes.map(clean)];
}

const names = Object.keys(drawings);
/** The characters of an icon in `iconFont`: its lines and its glass, if any. */
export const icons = Object.freeze(
  Object.fromEntries(
    names.map((name, i) => {
      const parts = drawings[name].shapes ? [0, 1] : [0];
      return [
        `${name}Icon`,
        parts.map((part) => String.fromCodePoint(0xe000 + i * 2 + part)),
      ];
    }),
  ),
);

/** All icons as a font in IPP's own format (IPPF 1). */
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
  const glyphs = [[], ...names.flatMap((name) => outlines(drawings[name]))];
  bytes.push(...new TextEncoder().encode("IPPF"));
  word(1, size);
  // Ascent, descent and line gap: a line is exactly one icon high.
  float(size, 0, 0);
  word(glyphs.length, glyphs.length - 1, 0);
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
  for (let i = 1; i < glyphs.length; i++) word(0xe000 + i - 1, i);
  return Uint8Array.from(bytes);
}

/** The outlines of an icon and of its glass, as paths of an SVG. */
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
    if (i) path.setAttribute("opacity", String(glass));
    svg.append(path);
  }
  return svg;
}
