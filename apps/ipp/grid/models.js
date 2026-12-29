// The figures that stand on the blocks of a graph and show what a node is. They
// are made of the same dark glass as the tiles: few, plain volumes with a thin
// line around each, that can be told apart by their outline alone. A figure is
// still until its node is at work. Then the parts that would really move in such
// a thing do, see motion.js.
//
// A figure is drawn around X 0 and stands on Y 0. It stays inside of the space
// that @ipp/graph keeps free for it: 0.88 units to each side, 1.25 up, and 0.6
// to the front and to the back, where all but what is round is drawn deeper by a
// quarter.
import { blockLip } from "../web/ground.mjs";
import { blockMesh } from "./diagram-mesh.js";
import { around, moves } from "./motion.js";
import { arc, circle, rect, regular, rounded, Solid } from "./solid.js";

const deep = 0.4;
/** What lights up when it is its turn. */
const lit = (m, by, make) => m.moving(moves.light, { by }, make);
const hops = (m, by, make) => m.moving(moves.hop, { by }, make);
/** What turns around a place and looks the same `n` times on the way. */
const turns = (m, at, n, make) =>
  m.moving(moves.turn, { at, by: around(n) }, make);
const mirrored = (outline) => outline.map(([x, y]) => [-x, y]).reverse();
/** Part of a bar from one point to another. */
function bar([x, y], [r, t], half) {
  const length = Math.hypot(r - x, t - y);
  const [a, b] = [((r - x) / length) * half, ((t - y) / length) * half];
  return [
    [x + b, y - a],
    [r + b, t - a],
    [r - b, t + a],
    [x - b, y + a],
  ];
}
/** A thick line through some points, as one outline. */
function band(points, half) {
  const side = (sign) =>
    points.map((p, i) => {
      const [a, b] = [points[i - 1] ?? p, points[i + 1] ?? p];
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      return [
        p[0] + (sign * half * (b[1] - a[1])) / length,
        p[1] - (sign * half * (b[0] - a[0])) / length,
      ];
    });
  return [...side(1), ...side(-1).reverse()];
}
/** A person as a bust: a head over round shoulders. */
function person(m, x, z, s, y = 0) {
  m.lathe(
    [
      [0.4, 0],
      [0.4, 0.16],
      [0.36, 0.34],
      [0.26, 0.47],
      [0.12, 0.54],
      [0, 0.55],
    ].map(([r, t]) => [r * s, y + t * s]),
    { x, z },
  );
  m.ball(x, y + 0.86 * s, 0.25 * s, { z });
}
/** A flat screen on a front, with a frame around it. */
function screen(m, x, y, r, t, back, front, frame = 0.07) {
  m.plate(rounded(x, y, r, t, 0.05, 2), back, front);
  m.inlay(rect(x + frame, y + frame, r - frame, t - frame), front);
}

export const models = {
  // What runs.
  service(m) {
    m.plate(regular(0, 0.6, 0.66, 6), -0.3, 0.24);
    turns(m, [0, 0.6], 6, () => {
      m.plate(regular(0, 0.6, 0.4, 6), 0.24, 0.34);
      m.inlay(regular(0, 0.6, 0.2, 6), 0.34);
    });
  },
  server(m) {
    for (const [i, y] of [0, 0.4, 0.8].entries()) {
      m.brick(-0.56, y, -deep, 0.56, y + 0.34, 0.32);
      m.inlay(rect(-0.46, y + 0.09, 0.2, y + 0.25), 0.32);
      lit(m, 0.22 * i, () =>
        m.stroke(
          [
            [0.32, y + 0.17],
            [0.44, y + 0.17],
          ],
          0.32,
          0.035,
        ),
      );
    }
  },
  worker(m) {
    const teeth = 8;
    const outline = Array.from({ length: teeth }, (_, i) => {
      const middle = -90 + (360 * i) / teeth;
      return [
        ...arc(0, 0.6, 0.44, middle - 21, middle - 14, 1),
        ...arc(0, 0.6, 0.6, middle - 10, middle + 10, 1),
        ...arc(0, 0.6, 0.44, middle + 14, middle + 21, 1),
      ];
    }).flat();
    turns(m, [0, 0.6], teeth, () => m.plate(outline, -0.2, 0.2));
    m.plate(circle(0, 0.6, 0.24), 0.2, 0.28);
    m.inlay(circle(0, 0.6, 0.13, 16), 0.28);
  },
  function(m) {
    m.plate(
      [
        [-0.5, 0],
        [-0.25, 0],
        [-0.01, 0.5],
        [0.22, 0],
        [0.5, 0],
        [-0.08, 1.2],
        [-0.42, 1.2],
        [-0.42, 1.02],
        [-0.22, 1.02],
        [-0.14, 0.82],
      ],
      -0.18,
      0.18,
    );
  },
  api(m) {
    const bracket = [
      [-0.72, 0.04],
      [-0.4, 0.04],
      [-0.4, 0.2],
      [-0.54, 0.2],
      [-0.54, 0.96],
      [-0.4, 0.96],
      [-0.4, 1.12],
      [-0.72, 1.12],
    ];
    m.plate(bracket, -0.2, 0.2);
    m.plate(mirrored(bracket), -0.2, 0.2);
    for (const [i, x] of [-0.24, 0, 0.24].entries())
      hops(m, 0.16 * i, () =>
        m.brick(x - 0.08, 0.5, -0.08, x + 0.08, 0.66, 0.08),
      );
  },
  gateway(m) {
    m.plate(
      [
        [-0.72, 0],
        [-0.36, 0],
        ...arc(0, 0.5, 0.36, 180, 0),
        [0.36, 0],
        [0.72, 0],
        [0.72, 1.02],
        [-0.72, 1.02],
      ],
      -0.28,
      0.28,
    );
    m.brick(-0.8, 1.02, -0.34, 0.8, 1.16, 0.34);
  },
  router(m) {
    m.brick(-0.66, 0, -deep, 0.66, 0.36, deep);
    for (const [i, x] of [-0.5, -0.3, -0.1].entries())
      lit(m, 0.2 * i, () => m.inlay(rect(x, 0.12, x + 0.13, 0.25), deep));
    m.stroke(
      [
        [0.32, 0.18],
        [0.52, 0.18],
      ],
      deep,
    );
    for (const x of [-0.5, 0.5]) {
      m.brick(x - 0.045, 0.36, -0.2, x + 0.045, 1.12, -0.11);
      lit(m, x < 0 ? 0 : 0.5, () =>
        m.ball(x, 1.14, 0.08, { z: -0.155, sides: 10 }),
      );
    }
  },
  network(m) {
    const nodes = [
      [0, 0.94],
      [-0.52, 0.22],
      [0.52, 0.22],
    ];
    for (const [i, from] of nodes.entries())
      m.plate(bar(from, nodes[(i + 1) % 3], 0.045), -0.05, 0.05);
    for (const [i, [x, y]] of nodes.entries())
      lit(m, i / 3, () =>
        m.brick(x - 0.21, y - 0.21, -0.22, x + 0.21, y + 0.21, 0.22),
      );
  },
  cluster(m) {
    for (const [y, all] of [
      [0, [-0.48, 0, 0.48]],
      [0.43, [-0.24, 0.24]],
      [0.86, [0]],
    ])
      for (const x of all)
        lit(m, 0.5 * y + 0.2 * (x + 0.48), () =>
          m.brick(x - 0.2, y, -0.22, x + 0.2, y + 0.38, 0.22),
        );
  },
  container(m) {
    m.brick(-0.78, 0, -0.32, 0.78, 0.8, 0.3);
    for (let i = 0; i < 7; i++) {
      const x = -0.66 + 0.22 * i;
      lit(m, 0.09 * i, () => m.brick(x - 0.05, 0.1, 0.3, x + 0.05, 0.7, 0.35));
    }
  },
  package(m) {
    m.brick(-0.5, 0, -0.38, 0.5, 0.9, 0.34);
    m.brick(-0.1, 0, -0.38, 0.1, 0.94, 0.38);
    m.stroke(
      [
        [-0.4, 0.14],
        [-0.22, 0.14],
      ],
      0.34,
    );
  },
  cloud(m) {
    const lumps = [
      [-0.46, 0.42, 0.34],
      [-0.06, 0.64, 0.42],
      [0.44, 0.46, 0.38],
    ];
    const top = (x) =>
      Math.max(
        ...lumps.map(([a, b, r]) =>
          Math.abs(x - a) < r ? b + Math.sqrt(r * r - (x - a) ** 2) : 0,
        ),
      );
    const outline = [];
    for (let i = 0; i <= 44; i++) {
      const x = 0.815 - (1.61 * i) / 44;
      outline.push([x, top(x)]);
    }
    m.plate(
      [
        ...arc(-0.46, 0.42, 0.34, 180, 270, 6),
        ...arc(0.44, 0.46, 0.38, 270, 360, 6),
        ...outline.slice(1, -1),
      ],
      -0.24,
      0.24,
    );
  },
  chip(m) {
    const [low, high] = [0.14, 1.06];
    for (const at of [-0.3, 0, 0.3])
      lit(m, 0.4 + 0.3 * at, () => {
        m.brick(at - 0.05, 0, -0.06, at + 0.05, low, 0.06);
        m.brick(at - 0.05, high, -0.06, at + 0.05, high + 0.12, 0.06);
        m.brick(-0.6, 0.55 + at, -0.06, -0.46, 0.65 + at, 0.06);
        m.brick(0.46, 0.55 + at, -0.06, 0.6, 0.65 + at, 0.06);
      });
    m.brick(-0.46, low, -0.14, 0.46, high, 0.14);
    lit(m, 0, () => {
      m.plate(rect(-0.26, 0.34, 0.26, 0.86), 0.14, 0.22);
      m.inlay(rect(-0.18, 0.42, 0.18, 0.78), 0.22);
    });
  },

  // Where things are kept.
  database(m) {
    for (const [i, y] of [0, 0.36, 0.72].entries())
      m.moving(moves.spread, { by: i / 2 }, () =>
        m.lathe(
          [
            [0.58, y],
            [0.58, y + 0.32],
          ],
          { sides: 32 },
        ),
      );
  },
  store(m) {
    m.brick(-0.66, 0, -deep, 0.66, 1.2, -0.28);
    for (const x of [-0.66, 0.6]) m.brick(x, 0, -0.28, x + 0.06, 1.2, 0.3);
    for (const y of [0, 0.57, 1.14])
      m.brick(-0.6, y, -0.28, 0.6, y + 0.06, 0.3);
    for (const [i, [x, y, w, h]] of [
      [-0.5, 0.06, 0.42, 0.34],
      [0.04, 0.06, 0.36, 0.4],
      [-0.48, 0.63, 0.26, 0.38],
      [-0.12, 0.63, 0.5, 0.26],
    ].entries())
      lit(m, 0.2 * i, () => m.brick(x, y, -0.2, x + w, y + h, 0.2));
  },
  bucket(m) {
    m.lathe(
      [
        [0.36, 0],
        [0.5, 0.74],
        [0.57, 0.74],
        [0.57, 0.86],
      ],
      { sides: 24 },
    );
    m.plate(
      band(
        arc(0, 0, 0.5, 0, 180, 12).map(([x, y]) => [x, 0.84 + 0.66 * y]),
        0.03,
      ),
      -0.03,
      0.03,
    );
  },
  cache(m) {
    for (const [i, s] of [1, 0.86, 0.72, 0.58].entries())
      m.moving(moves.spread, { by: i / 3 }, () =>
        m.brick(
          -0.66 * s,
          0.27 * i,
          -deep * s,
          0.66 * s,
          0.27 * i + 0.13,
          deep * s,
        ),
      );
  },
  queue(m) {
    m.brick(-0.86, 0, -0.32, 0.86, 0.1, 0.32);
    // The one on the left only comes when they move on.
    for (const x of [-32, -17, -2, 13].map((n) => n / 32))
      m.moving(moves.advance, { at: [x, 0.38], by: 15 / 32 }, () =>
        m.brick(x - 0.2, 0.18, -0.2, x + 0.2, 0.58, 0.2),
      );
    // The first one is on its way.
    m.plate(
      [
        [0.68, 0.24],
        [0.84, 0.38],
        [0.68, 0.52],
      ],
      -0.06,
      0.06,
    );
  },
  file(m) {
    m.plate(rect(-0.3, 0.1, 0.54, 1.2), -0.22, -0.14);
    m.plate(
      [
        [-0.46, 0],
        [0.42, 0],
        [0.42, 0.84],
        [0.16, 1.1],
        [-0.46, 1.1],
      ],
      -0.02,
      0.08,
    );
    m.plate(
      [
        [0.16, 0.84],
        [0.42, 0.84],
        [0.16, 1.1],
      ],
      0.08,
      0.12,
    );
    for (const [i, [y, r]] of [
      [0.66, 0.06],
      [0.46, 0.28],
      [0.26, 0.2],
    ].entries())
      lit(m, 0.2 * i, () =>
        m.stroke(
          [
            [-0.32, y],
            [r, y],
          ],
          0.08,
        ),
      );
  },
  folder(m) {
    m.plate(
      [
        [-0.66, 0],
        [0.66, 0],
        [0.66, 0.9],
        [-0.06, 0.9],
        [-0.18, 1.04],
        [-0.66, 1.04],
      ],
      -0.2,
      -0.08,
    );
    hops(m, 0, () => m.plate(rect(-0.5, 0.1, 0.5, 0.98), -0.04, 0.02));
    m.plate(rounded(-0.66, 0, 0.66, 0.72, 0.06, 2), 0.06, 0.2);
  },
  book(m) {
    for (const [i, [x, w, h]] of [
      [-0.62, 0.3, 0.98],
      [-0.28, 0.22, 0.82],
      [-0.02, 0.32, 1.14],
      [0.34, 0.26, 0.9],
    ].entries()) {
      lit(m, 0.2 * i, () => m.brick(x, 0, -0.32, x + w, h, 0.3));
      for (const y of [0.18, h - 0.18])
        m.stroke(
          [
            [x + 0.06, y],
            [x + w - 0.06, y],
          ],
          0.3,
          0.022,
        );
    }
  },
  filter(m) {
    m.lathe(
      [
        [0.11, 0],
        [0.11, 0.42],
        [0.6, 0.92],
        [0.6, 1.08],
      ],
      { sides: 24 },
    );
  },
  search(m) {
    m.plate(bar([0.66, 0.08], [0.1, 0.5], 0.095), -0.08, 0.08);
    m.plate(circle(-0.14, 0.74, 0.46), -0.12, 0.12);
    m.inlay(circle(-0.14, 0.74, 0.33), 0.12);
    m.stroke(arc(-0.14, 0.74, 0.21, 100, 170, 5), 0.13);
  },

  // Who does it.
  actor(m) {
    m.lathe([
      [0.46, 0],
      [0.46, 0.13],
      [0.32, 0.19],
      [0.2, 0.42],
      [0.17, 0.64],
      [0.3, 0.66],
      [0.3, 0.74],
      [0, 0.75],
    ]);
    m.ball(0, 0.95, 0.25);
  },
  agent(m) {
    m.plate(
      [
        [-0.52, 0],
        [0.52, 0],
        [0.52, 0.12],
        [0.36, 0.24],
        [-0.36, 0.24],
        [-0.52, 0.12],
      ],
      -0.26,
      0.26,
    );
    for (const x of [-0.62, 0.5]) m.brick(x, 0.46, -0.12, x + 0.12, 0.78, 0.12);
    m.plate(rounded(-0.5, 0.29, 0.5, 0.97, 0.12), -0.28, 0.28);
    m.inlay(rounded(-0.38, 0.41, 0.38, 0.85, 0.08), 0.28);
    for (const x of [-0.17, 0.17])
      m.moving(moves.look, { at: [x, 0.64] }, () =>
        m.stroke(
          [
            [x, 0.57],
            [x, 0.71],
          ],
          0.29,
          0.052,
        ),
      );
    m.brick(-0.03, 0.97, -0.03, 0.03, 1.1, 0.03);
    lit(m, 0, () => m.ball(0, 1.15, 0.08, { sides: 12 }));
  },
  model(m) {
    const layers = [
      [-0.62, [0.32, 0.88]],
      [0, [0.14, 0.6, 1.06]],
      [0.62, [0.32, 0.88]],
    ];
    for (const [i, [x, all]] of layers.slice(1).entries())
      for (const t of all)
        for (const y of layers[i][1])
          m.plate(bar([layers[i][0], y], [x, t], 0.022), -0.02, 0.02);
    for (const [i, [x, all]] of layers.entries())
      lit(m, 0.25 * i, () => {
        for (const y of all) m.ball(x, y, 0.135, { sides: 14 });
      });
  },
  user(m) {
    person(m, 0, 0, 1.08);
  },
  team(m) {
    lit(m, 0.3, () => person(m, -0.56, -0.24, 0.72));
    lit(m, 0.6, () => person(m, 0.56, -0.24, 0.72));
    lit(m, 0, () => person(m, 0, 0.12, 1));
  },
  tool(m) {
    // An open spanner that stands on its handle.
    m.plate(
      [
        [-0.13, 0],
        [0.13, 0],
        [0.13, 0.56],
        ...arc(0, 0.86, 0.34, -65, 68),
        [0.13, 0.92],
        [0, 0.8],
        [-0.13, 0.92],
        ...arc(0, 0.86, 0.34, 112, 245),
        [-0.13, 0.56],
      ],
      -0.12,
      0.12,
    );
    m.brick(-0.34, 0, -0.26, 0.34, 0.12, 0.26);
  },
  plug(m) {
    for (const x of [-0.24, 0.12])
      m.brick(x, 0.84, -0.06, x + 0.12, 1.18, 0.06);
    m.plate(
      [
        [-0.13, 0.2],
        [0.13, 0.2],
        [0.42, 0.46],
        [0.42, 0.84],
        [-0.42, 0.84],
        [-0.42, 0.46],
      ],
      -0.22,
      0.22,
    );
    m.brick(-0.07, 0, -0.07, 0.07, 0.2, 0.07);
  },
  stage(m) {
    for (const [i, z] of [-0.24, 0, 0.24].entries())
      for (const x of [-0.6, -0.36, -0.12, 0.12, 0.36, 0.6])
        hops(m, 0.3 * (x + 0.6) + 0.12 * i, () =>
          m.brick(
            ...[x - 0.105, 0, z - 0.105],
            ...[x + 0.105, 0.24 - 0.07 * i, z + 0.105],
          ),
        );
    screen(m, -0.42, 0.34, 0.42, 1.04, -0.27, -0.2);
  },

  // What people see and hear.
  sound(m) {
    for (const [i, h] of [0.34, 0.7, 1.02, 0.56, 1.18, 0.8, 0.42].entries()) {
      const x = 0.22 * (i - 3);
      m.moving(moves.play, { at: [x, 0.6], by: (0.31 * i) % 1 }, () =>
        m.brick(x - 0.08, 0.6 - h / 2, -0.16, x + 0.08, 0.6 + h / 2, 0.16),
      );
    }
  },
  microphone(m) {
    const top = [
      [0, 0.44],
      [0.14, 0.47],
      [0.22, 0.56],
      [0.24, 0.8],
      [0.24, 0.98],
      [0.2, 1.1],
      [0.12, 1.18],
      [0, 1.21],
    ];
    lit(m, 0, () => m.lathe(top));
    m.plate(band(arc(0, 0.68, 0.36, 180, 360, 12), 0.04), -0.05, 0.05);
    m.brick(-0.045, 0.08, -0.045, 0.045, 0.32, 0.045);
    m.lathe([
      [0.32, 0],
      [0.32, 0.08],
    ]);
  },
  video(m) {
    screen(m, -0.78, 0.06, 0.78, 1.08, -0.1, 0.1, 0.09);
    lit(m, 0, () =>
      m.plate(
        [
          [-0.2, 0.3],
          [0.32, 0.57],
          [-0.2, 0.84],
        ],
        0.1,
        0.24,
      ),
    );
  },
  camera(m) {
    m.plate(
      [
        [-0.64, 0.06],
        [0.64, 0.06],
        [0.64, 0.82],
        [0.28, 0.82],
        [0.2, 0.98],
        [-0.2, 0.98],
        [-0.28, 0.82],
        [-0.64, 0.82],
      ],
      -0.24,
      0.14,
    );
    m.plate(circle(0, 0.45, 0.31), 0.14, 0.32);
    lit(m, 0, () => m.inlay(circle(0, 0.45, 0.2), 0.32));
    m.stroke(
      [
        [0.44, 0.69],
        [0.54, 0.69],
      ],
      0.14,
      0.035,
    );
  },
  image(m) {
    screen(m, -0.7, 0.04, 0.7, 1.08, -0.1, 0.08, 0.08);
    m.plate(
      [
        [-0.2, 0.14],
        [0.6, 0.14],
        [0.24, 0.62],
      ],
      0.08,
      0.13,
    );
    m.plate(
      [
        [-0.6, 0.14],
        [0.16, 0.14],
        [-0.24, 0.8],
      ],
      0.08,
      0.17,
    );
    lit(m, 0, () => m.plate(circle(0.36, 0.8, 0.1, 16), 0.08, 0.14));
  },

  // What happens.
  message(m) {
    m.plate(rect(-0.66, 0.1, 0.66, 0.98), -0.12, 0.1);
    m.plate(
      [
        [-0.66, 0.98],
        [0, 0.46],
        [0.66, 0.98],
      ],
      0.1,
      0.18,
    );
    m.stroke(
      [
        [-0.56, 0.2],
        [-0.2, 0.52],
      ],
      0.1,
      0.022,
    );
    m.stroke(
      [
        [0.56, 0.2],
        [0.2, 0.52],
      ],
      0.1,
      0.022,
    );
  },
  event(m) {
    m.plate(
      [
        [-0.16, 0],
        [0.44, 0.72],
        [0.1, 0.72],
        [0.28, 1.2],
        [-0.18, 1.2],
        [-0.42, 0.52],
        [-0.06, 0.52],
      ],
      -0.17,
      0.17,
    );
  },
  clock(m) {
    m.plate(circle(0, 0.62, 0.56, 28), -0.18, 0.16);
    m.inlay(circle(0, 0.62, 0.44), 0.16);
    m.stroke(
      [
        [0, 0.62],
        [0.2, 0.5],
      ],
      0.17,
      0.034,
    );
    turns(m, [0, 0.62], 1, () =>
      m.stroke(
        [
          [0, 0.62],
          [0, 0.94],
        ],
        0.17,
        0.034,
      ),
    );
    for (const x of [-0.42, 0.3]) m.brick(x, 0, -0.1, x + 0.12, 0.2, 0.08);
  },
  calendar(m) {
    m.plate(rounded(-0.58, 0, 0.58, 1.04, 0.05, 2), -0.14, 0.12);
    m.brick(-0.58, 0.8, -0.18, 0.58, 1.04, 0.17);
    for (const x of [-0.34, 0.26])
      m.brick(x, 0.96, -0.05, x + 0.08, 1.18, 0.05);
    for (const y of [0.12, 0.34, 0.56])
      for (const x of [-0.46, -0.21, 0.04, 0.29])
        if (y > 0.2 || x < 0.2)
          lit(m, 0.8 * (0.56 - y) + 0.1 * (x + 0.46), () =>
            m.brick(x, y, 0.12, x + 0.17, y + 0.15, 0.17),
          );
  },
  alert(m) {
    m.lathe([
      [0.5, 0.16],
      [0.5, 0.24],
      [0.36, 0.38],
      [0.32, 0.72],
      [0.22, 0.95],
      [0.08, 1.04],
      [0, 1.05],
    ]);
    m.moving(moves.swing, { at: [0, 0.75] }, () =>
      m.ball(0, 0.1, 0.1, { sides: 12 }),
    );
    m.ball(0, 1.12, 0.08, { sides: 12 });
  },
  flag(m) {
    m.brick(-0.5, 0, -0.14, -0.14, 0.1, 0.14);
    m.brick(-0.36, 0.1, -0.04, -0.28, 1.2, 0.04);
    m.plate(
      [
        [-0.28, 0.54],
        [0.58, 0.54],
        [0.4, 0.86],
        [0.58, 1.18],
        [-0.28, 1.18],
      ],
      -0.05,
      0.05,
    );
  },
  decision(m) {
    m.lathe(
      [
        [0, 0.02],
        [0.54, 0.6],
        [0, 1.2],
      ],
      { sides: 4, flat: true },
    );
  },
  test(m) {
    m.lathe(
      [
        [0.54, 0],
        [0.56, 0.08],
        [0.17, 0.74],
        [0.17, 1.08],
        [0.24, 1.1],
        [0.24, 1.18],
      ],
      { sides: 24 },
    );
  },

  // What keeps it safe.
  lock(m) {
    hops(m, 0, () =>
      m.plate(
        [
          ...arc(0, 0.7, 0.36, 0, 180),
          [-0.36, 0.5],
          [-0.22, 0.5],
          ...arc(0, 0.7, 0.22, 180, 0),
          [0.22, 0.5],
          [0.36, 0.5],
        ],
        -0.09,
        0.09,
      ),
    );
    m.plate(rounded(-0.5, 0, 0.5, 0.66, 0.05, 2), -0.24, 0.24);
    m.inlay(circle(0, 0.4, 0.09, 12), 0.24);
    m.inlay(rect(-0.035, 0.16, 0.035, 0.34), 0.24);
  },
  key(m) {
    m.plate(circle(-0.4, 0.62, 0.38), -0.11, 0.11);
    m.inlay(circle(-0.4, 0.62, 0.17, 16), 0.11);
    m.plate(
      [
        [-0.04, 0.53],
        [0.34, 0.53],
        [0.34, 0.27],
        [0.48, 0.27],
        [0.48, 0.53],
        [0.6, 0.53],
        [0.6, 0.35],
        [0.74, 0.35],
        [0.74, 0.71],
        [-0.04, 0.71],
      ],
      -0.09,
      0.09,
    );
  },
  shield(m) {
    const outline = (s, y) => [
      [0, y],
      ...[
        [0.32, 0.2],
        [0.52, 0.5],
        [0.56, 0.98],
        [0.28, 1.04],
        [0, 1.18],
        [-0.28, 1.04],
        [-0.56, 0.98],
        [-0.52, 0.5],
        [-0.32, 0.2],
      ].map(([x, t]) => [s * x, 0.62 + s * (t - 0.62)]),
    ];
    m.plate(outline(1, 0.02), -0.14, 0.12);
    m.plate(outline(0.74, 0.18), 0.12, 0.2);
    m.stroke(
      [
        [-0.2, 0.62],
        [-0.05, 0.46],
        [0.22, 0.8],
      ],
      0.2,
      0.045,
    );
  },
  wall(m) {
    for (const [row, all] of [
      [
        0,
        [
          [-0.78, -0.3],
          [-0.24, 0.24],
          [0.3, 0.78],
        ],
      ],
      [
        1,
        [
          [-0.78, -0.57],
          [-0.51, -0.03],
          [0.03, 0.51],
          [0.57, 0.78],
        ],
      ],
      [
        2,
        [
          [-0.78, -0.3],
          [-0.24, 0.24],
          [0.3, 0.78],
        ],
      ],
    ])
      for (const [x, r] of all)
        lit(m, 0.2 * row + 0.2 * (x + 0.78), () =>
          m.brick(x, 0.36 * row, -0.2, r, 0.36 * row + 0.3, 0.2),
        );
  },

  // Where people work with it.
  web(m) {
    m.ball(0, 0.62, 0.56, { sides: 24 });
    for (const [i, y] of [0.36, 0.62, 0.88].entries()) {
      const r = Math.sqrt(0.56 ** 2 - (y - 0.62) ** 2) + 0.012;
      lit(m, 0.2 * i, () =>
        m.lathe(
          [
            [r, y - 0.014],
            [r, y + 0.014],
          ],
          { sides: 24 },
        ),
      );
    }
    m.lathe([
      [0.3, 0],
      [0.24, 0.1],
    ]);
  },
  browser(m) {
    screen(m, -0.76, 0, 0.76, 1.12, -0.1, 0.1, 0.07);
    m.brick(-0.76, 0.9, -0.12, 0.76, 1.12, 0.15);
    for (const x of [-0.62, -0.5, -0.38])
      m.inlay(circle(x, 1.01, 0.035, 10), 0.15);
    m.brick(-0.6, 0.16, 0.1, -0.24, 0.78, 0.14);
    for (const [i, [y, r]] of [
      [0.7, 0.56],
      [0.52, 0.4],
      [0.34, 0.5],
    ].entries())
      lit(m, 0.2 * i, () =>
        m.stroke(
          [
            [-0.1, y],
            [r, y],
          ],
          0.11,
        ),
      );
  },
  terminal(m) {
    screen(m, -0.74, 0, 0.74, 1.08, -0.16, 0.12, 0.08);
    m.stroke(
      [
        [-0.5, 0.78],
        [-0.28, 0.6],
        [-0.5, 0.42],
      ],
      0.13,
      0.036,
    );
    lit(m, 0, () =>
      m.stroke(
        [
          [-0.14, 0.4],
          [0.18, 0.4],
        ],
        0.13,
        0.036,
      ),
    );
  },
  desktop(m) {
    m.brick(-0.34, 0, -0.24, 0.34, 0.07, 0.24);
    m.brick(-0.08, 0.07, -0.1, 0.08, 0.36, 0.02);
    screen(m, -0.78, 0.3, 0.78, 1.2, -0.06, 0.08, 0.07);
  },
  phone(m) {
    m.plate(rounded(-0.34, 0, 0.34, 1.2, 0.09), -0.08, 0.08);
    m.inlay(rect(-0.26, 0.16, 0.26, 1.06), 0.08);
    m.stroke(
      [
        [-0.07, 0.08],
        [0.07, 0.08],
      ],
      0.08,
      0.02,
    );
  },
  code(m) {
    const left = band(
      [
        [-0.4, 1.02],
        [-0.72, 0.58],
        [-0.4, 0.14],
      ],
      0.09,
    );
    m.plate(left, -0.17, 0.17);
    m.plate(mirrored(left), -0.17, 0.17);
    lit(m, 0, () =>
      m.plate(bar([-0.13, 0.08], [0.13, 1.1], 0.075), -0.17, 0.17),
    );
  },
  repository(m) {
    m.plate(bar([-0.32, 0.18], [-0.32, 1.02], 0.05), -0.05, 0.05);
    m.plate(
      band(
        [
          [-0.32, 0.36],
          [0.06, 0.42],
          [0.32, 0.8],
        ],
        0.05,
      ),
      -0.05,
      0.05,
    );
    for (const [i, [x, y]] of [
      [-0.32, 0.18],
      [-0.32, 1.02],
      [0.32, 0.86],
    ].entries())
      lit(m, 0.3 * i, () => m.plate(circle(x, y, 0.18, 18), -0.15, 0.15));
  },
  settings(m) {
    for (const [i, [x, y]] of [
      [-0.5, 0.74],
      [0, 0.32],
      [0.5, 0.88],
    ].entries()) {
      m.brick(x - 0.05, 0.02, -0.05, x + 0.05, 1.18, 0.05);
      hops(m, 0.3 * i, () =>
        m.brick(x - 0.18, y - 0.11, -0.16, x + 0.18, y + 0.11, 0.16),
      );
    }
  },

  // What it amounts to.
  gauge(m) {
    m.plate(
      [...arc(0, 0.22, 0.72, 0, 180, 16), [-0.72, 0.02], [0.72, 0.02]],
      -0.18,
      0.16,
    );
    m.inlay(arc(0, 0.26, 0.56, 0, 180, 16), 0.16);
    m.moving(moves.swing, { at: [0, 0.27] }, () =>
      m.stroke(
        [
          [0, 0.3],
          [0.26, 0.62],
        ],
        0.17,
        0.036,
      ),
    );
    m.plate(circle(0, 0.27, 0.1, 14), 0.16, 0.24);
  },
  chart(m) {
    m.brick(-0.74, 0, -0.26, 0.74, 0.08, 0.26);
    for (const [i, h] of [0.4, 0.68, 0.54, 1.12].entries()) {
      const x = -0.52 + 0.345 * i;
      m.moving(moves.play, { at: [x, 0.08], by: 0.23 * i }, () =>
        m.brick(x - 0.12, 0.08, -0.14, x + 0.12, h, 0.14),
      );
    }
  },
  payment(m) {
    m.plate(rounded(-0.7, 0.14, 0.7, 1.04, 0.09), -0.06, 0.06);
    m.inlay(rect(-0.7, 0.72, 0.7, 0.88), 0.06);
    lit(m, 0, () => m.plate(rect(-0.54, 0.34, -0.3, 0.52), 0.06, 0.1));
    m.stroke(
      [
        [0.1, 0.34],
        [0.52, 0.34],
      ],
      0.06,
    );
    m.brick(-0.5, 0, -0.16, 0.5, 0.14, 0.16);
  },
  shop(m) {
    m.brick(-0.6, 0, -0.32, 0.6, 0.72, 0.1);
    m.inlay(rect(-0.48, 0.18, 0.08, 0.58), 0.1);
    m.inlay(rect(0.22, 0, 0.48, 0.58), 0.1);
    m.brick(-0.6, 0.72, -0.32, 0.6, 1.02, -0.06);
    // An awning of stripes that hang down in front.
    for (let i = 0; i < 6; i++) {
      const x = -0.72 + 0.24 * i;
      const [back, front] = [-0.06, 0.36];
      const at = (z, low, high) => [
        [x, low, z],
        [x + 0.24, low, z],
        [x + 0.24, high, z],
        [x, high, z],
      ];
      const tone = i % 2 ? 0.05 : undefined;
      const [[a, b, c, d], [, , q, p]] = [
        at(front, 0.6, 0.74),
        at(back, 0.9, 1.0),
      ];
      m.face([a, b, c, d], { tone });
      m.face([d, c, q, p], { tone });
      if (i === 5) m.face([b, [b[0], 0.86, back], q, c]);
      if (!i) m.face([[a[0], 0.86, back], a, d, p]);
    }
  },
  home(m) {
    m.brick(-0.5, 0, -0.3, 0.5, 0.62, 0.26);
    m.brick(0.24, 0.7, -0.12, 0.4, 1.14, 0.04);
    m.plate(
      [
        [-0.68, 0.6],
        [0.68, 0.6],
        [0, 1.18],
      ],
      -0.36,
      0.34,
    );
    m.inlay(rect(-0.13, 0, 0.13, 0.42), 0.26);
  },
  place(m) {
    m.lathe([
      [0.36, 0],
      [0.36, 0.06],
    ]);
    m.plate([[0, 0.1], ...arc(0, 0.8, 0.38, -28, 208, 16)], -0.16, 0.16);
    m.inlay(circle(0, 0.8, 0.16, 16), 0.16);
  },
  company(m) {
    m.brick(-0.62, 0, -0.34, 0.12, 1.2, 0.18);
    m.brick(0.12, 0, -0.34, 0.64, 0.74, 0.3);
    for (const [i, y] of [0.22, 0.52, 0.82].entries())
      for (const x of [-0.5, -0.17])
        lit(m, x < -0.3 ? 0.25 * i : 0.6 - 0.2 * i, () =>
          m.inlay(rect(x, y, x + 0.18, y + 0.18), 0.18),
        );
    m.inlay(rect(0.28, 0, 0.48, 0.36), 0.3);
  },
};

/** The outline of what a figure stands on, for a lathe. */
const plinths = {
  square: { sides: 4, flat: true, grow: Math.SQRT2 },
  octagon: { sides: 8, flat: true, grow: 1.08 },
  disc: { sides: 48, grow: 1 },
  discs: { sides: 48, grow: 1 },
};
/**
 * A block with the figure of its kind on top. Between them is a plinth, whose
 * shape says how the node acts, see platforms.ts in @ipp/graph.
 */
export function figuredMesh([w, h, d], { figure, plinth }) {
  const mesh = new Solid();
  mesh.at = [w / 2, h - blockLip, d / 2];
  const { shape, high, wide } = plinth;
  const { grow, ...form } = plinths[shape] ?? plinths.square;
  const tiers = shape === "discs" ? [1, 0.88] : [1];
  const each = high / tiers.length;
  for (const [i, part] of tiers.entries())
    mesh.lathe(
      [
        [part * grow * wide, i * each],
        [part * grow * wide, (i + 1) * each],
      ],
      form,
    );
  if (figure) {
    const { kind, scale } = figure;
    mesh.at[1] += high;
    mesh.scale = [scale, scale, 1.25 * scale];
    models[kind]?.(mesh);
  }
  return blockMesh("box", w, h, d, mesh);
}
