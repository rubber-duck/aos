// The figures that stand on the blocks of a graph and show what a node is. They
// are not signs but small machines and buildings, made of what the World is made
// of: boxes of dark glass on the grid, stacked, with a gap between them and light
// in a few places. Each fills its block and can be told apart by its outline
// alone. A figure is still until its node is at work. Then the parts that would
// really move in such a thing do, see motion.js.
//
// A figure stays inside of the space that @ipp/graph keeps free for it: five
// cells of the lattice to each side, seven up, and four to the front and back.
import { blockLip } from "../web/ground.mjs";
import { blockMesh } from "./diagram-mesh.js";
import { cells, moves, ringReach } from "./motion.js";
import { lattice, Solid } from "./solid.js";

/** What lights up when it is its turn. */
const lit = (m, by, make) => m.moving(moves.light, { by }, make);
const hops = (m, by, make) => m.moving(moves.hop, { by }, make);
/** A box in the middle, `half` cells to each side. */
const block = (m, y, t, half, deep = Math.min(half, 4), x = 0, z = 0) =>
  m.brick(x - half, y, z - deep, x + half, t, z + deep);
const both = (make) => [-1, 1].forEach(make);
/** A box and its mirror image on the left. */
const pair = (m, x, y, z, r, t, f) => {
  m.brick(x, y, z, r, t, f);
  m.brick(-r, y, z, -x, t, f);
};
/**
 * A picture in steps, from its lower left corner at `x` and `y`. Each of its
 * cells is `w` wide and `h` high, and cells that touch in a row are one box.
 */
function drawn(m, rows, [x, y], [w, h], half) {
  for (const [i, row] of rows.toReversed().entries())
    for (const { index, 0: run } of row.matchAll(/#+/g))
      m.brick(
        ...[x + w * index, y + h * i, -half],
        ...[x + w * (index + run.length), y + h * (i + 1), half],
      );
}
const turnedBack = (row) => [...row].reverse().join("");
/** Light in steps on a front: `rows` from the lowest at `y`, each `h` high. */
function steps(m, rows, y, h, front, level) {
  for (const [i, row] of rows.entries())
    for (const [x, r] of row)
      m.mark(x, y + h * i, r, y + h * (i + 1), front, level);
}
/** The places in a ring, from the upper left one clockwise. */
const ring = [
  [-1, 1],
  [0, 1],
  [1, 1],
  [1, 0],
  [1, -1],
  [0, -1],
  [-1, -1],
  [-1, 0],
];
/** A person: shoulders, a collar of light and a head that floats above. */
function person(m, x, z, s) {
  const part = (y, t, half, deep) =>
    block(m, s * y, s * t, s * half, s * deep, x, z);
  part(0, 1.9, 3.5, 2);
  part(1.9, 3.1, 2.4, 1.8);
  m.light(() => part(3.1, 3.7, 0.9, 0.9));
  part(3.7, 6.9, 1.7, 1.7);
}

export const models = {
  // What runs.
  service(m) {
    // Eight cubes around a core that shines through the gaps.
    for (const [i, y] of [0, 3.6].entries())
      m.moving(moves.spread, { by: i * 0.9 }, () =>
        both((x) =>
          both((z) => block(m, y, y + 3.1, 1.6, 1.6, 1.85 * x, 1.85 * z)),
        ),
      );
    m.light(() => lit(m, 0, () => block(m, 0.6, 6, 2.7)));
  },
  server(m) {
    for (const [i, y] of [0, 1.75, 3.5, 5.25].entries()) {
      m.brick(-3.8, y, -3, 3.8, y + 1.7, 3);
      m.mark(-3.1, y + 0.7, -0.3, y + 1, 3, 0.45);
      for (const [k, x] of [1.2, 2.1, 3].entries())
        lit(m, 0.22 * i + 0.11 * k, () =>
          m.mark(x - 0.28, y + 0.57, x + 0.28, y + 1.13, 3),
        );
    }
  },
  worker(m) {
    // A wheel of tiles that go around their hub.
    for (const [i, place] of ring.entries()) {
      const [x, y] = place.map((n) => n * ringReach);
      m.moving(moves.ring, { by: i / ring.length }, () =>
        m.brick(x - 1, y + 2.5, -1.4, x + 1, y + 4.5, 1.4),
      );
    }
    m.light(() => lit(m, 0, () => m.brick(-1.2, 2.3, -1, 1.2, 4.7, 0.6)));
  },
  function(m) {
    drawn(
      m,
      ["##....", ".##...", "..##..", ".####.", "##..##"],
      [-3.9, 0],
      [1.3, 1.4],
      1.4,
    );
  },
  api(m) {
    pair(m, 3, 0, -1.6, 4.5, 7, 1.6);
    pair(m, 1.6, 0, -1.6, 3, 1.5, 1.6);
    pair(m, 1.6, 5.5, -1.6, 3, 7, 1.6);
    for (const [i, x] of [-1.7, 0, 1.7].entries())
      m.light(() => hops(m, 0.16 * i, () => block(m, 2.9, 4.1, 0.6, 0.6, x)));
  },
  gateway(m) {
    pair(m, 2.2, 0, -2, 4.4, 4.6, 2);
    block(m, 4.6, 5.8, 5, 2.6);
    block(m, 5.8, 6.9, 3.6, 2);
    for (const [i, x] of [-1.3, 0, 1.3].entries())
      m.light(() => lit(m, 0.15 * i, () => block(m, 0, 4.6, 0.22, 0.22, x)));
  },
  router(m) {
    block(m, 0, 4.4, 1.6);
    m.light(() => lit(m, 0, () => block(m, 4.4, 5, 1)));
    block(m, 5, 6.2, 1.6);
    const ways = [
      [-3.3, 0],
      [0, -2.8],
      [3.3, 0],
      [0, 2.8],
    ];
    for (const [i, [x, z]] of ways.entries()) {
      const [wide, deep] = z ? [1, 1.2] : [1.7, 1];
      block(m, 0, 1.4, wide, deep, x, z);
      m.light(() =>
        lit(m, 0.25 * i, () =>
          block(m, 1.4, 2.2, 0.5, 0.5, x * 1.24, z * 1.12),
        ),
      );
    }
  },
  network(m) {
    block(m, 4.6, 6.9, 1.5, 1.5);
    m.light(() => {
      block(m, 3.4, 4.6, 0.2, 0.2);
      m.brick(-3.8, 3, -0.2, 3.8, 3.4, 0.2);
      for (const x of [-3.6, 0, 3.6]) block(m, 2.3, 3, 0.2, 0.2, x);
    }, 0.7);
    for (const [i, x] of [-3.6, 0, 3.6].entries())
      hops(m, 0.25 * i, () => block(m, 0, 2.3, 1.4, 1.4, x));
  },
  cluster(m) {
    for (const [y, all, rows] of [
      [0, [-2.9, 0, 2.9], [-1.4, 1.4]],
      [2.3, [-1.45, 1.45], [0]],
      [4.6, [0], [0]],
    ])
      for (const x of all)
        for (const z of rows)
          lit(m, 0.09 * y + 0.06 * (x + 2.9), () =>
            block(m, y, y + 2.3, 1.4, 1.4, x, z),
          );
  },
  container(m) {
    block(m, 0, 0.9, 5, 2.6);
    for (let i = 0; i < 5; i++)
      lit(m, 0.12 * i, () =>
        m.brick(2 * i - 4.9, 0.9, -2.4, 2 * i - 3.1, 4.7, 2.4),
      );
    m.light(() => block(m, 1, 4.6, 4.8, 2), 0.6);
    block(m, 4.7, 5.6, 5, 2.6);
  },
  package(m) {
    block(m, 0, 3.9, 3.4, 3);
    m.moving(moves.spread, { by: 0.8 }, () => {
      block(m, 3.9, 5.9, 3.9, 3.5);
      m.light(() => m.brick(-0.6, 5.9, -3.4, 0.6, 6.1, 3.4));
      m.mark(-0.55, 4, 0.55, 5.8, 3.5);
    });
    m.mark(-0.55, 0.1, 0.55, 3.8, 3);
  },
  cloud(m) {
    block(m, 2.2, 4, 4.9, 2.6);
    m.brick(-3.9, 4, -1.9, -1.1, 5.4, 2);
    m.brick(-1.1, 4, -2.2, 2.3, 6.9, 1.6);
    m.brick(2.3, 4, -1.6, 4.1, 5, 2.2);
    for (const x of [-3.5, -1.75, 0, 1.75, 3.5])
      m.light(() =>
        m.moving(moves.drop, { at: [x, 1.25], by: cells(1) }, () =>
          block(m, 0.5, 1.9, 0.25, 0.25, x, 1.4),
        ),
      );
  },
  chip(m) {
    for (const [i, n] of [-2.4, -0.8, 0.8, 2.4].entries())
      lit(m, 0.2 * i, () => {
        both((s) => block(m, 0, 1.5, 0.7, 0.4, 4.1 * s, n));
        block(m, 0, 1.5, 0.4, 0.5, n, 3.5);
      });
    block(m, 0.6, 2.8, 3.5, 3.1);
    m.light(() => lit(m, 0, () => block(m, 2.8, 3.3, 2.1, 1.9)));
    for (const x of [-1.4, 0, 1.4]) block(m, 3.3, 5.2, 0.5, 1.8, x);
  },

  // Where things are kept.
  database(m) {
    m.light(() => m.disc(0, 6.4, 3.1), 0.8);
    for (const [i, y] of [0, 2.4, 4.8].entries())
      m.moving(moves.spread, { by: 0.45 * i }, () => m.disc(y, y + 2.05, 3.9));
  },
  store(m) {
    // A wall of drawers. Some of them are open.
    const open = [0, 1.6, 0.5, 1.1, 0, 1.6, 0, 0.5, 0];
    for (let i = 0; i < 9; i++) {
      const [x, y] = [3.1 * (i % 3) - 4.65, 2.3 * Math.floor(i / 3)];
      const front = 1.2 + open[i];
      m.moving(moves.slide, { by: ((i * 4) % 9) / 9 }, () => {
        m.brick(x, y, -2.4, x + 3.1, y + 2.3, front);
        m.mark(x + 1, y + 1.05, x + 2.1, y + 1.4, front);
      });
    }
  },
  bucket(m) {
    // What is in it shows above the rim.
    for (const [i, [x, z, t]] of [
      [-1.4, -1, 6],
      [1.3, -1.2, 6.8],
      [-1.2, 1.3, 5.6],
      [1.4, 1.2, 5.2],
    ].entries())
      m.light(() => hops(m, 0.25 * i, () => block(m, 0, t, 1.1, 1.1, x, z)));
    for (const [y, t, half, deep] of [
      [0, 2.2, 3.3, 3],
      [2.2, 4.4, 3.9, 3.5],
    ]) {
      pair(m, half - 0.9, y, -deep, half, t, deep);
      both((s) => block(m, y, t, half - 0.9, 0.45, 0, s * (deep - 0.45)));
    }
  },
  cache(m) {
    for (const [i, half] of [4, 2.9, 1.8].entries())
      m.moving(moves.spread, { by: 0.3 * i }, () =>
        block(m, 1.9 * i, 1.9 * i + 1.9, half),
      );
    m.moving(moves.spread, { by: 0.9 }, () =>
      m.light(() => block(m, 5.7, 6.7, 0.9)),
    );
  },
  queue(m) {
    block(m, 0, 0.8, 5, 1.9);
    // The one on the left only comes when they move on.
    for (const x of [-6, -3.5, -1, 1.5, 4])
      m.moving(moves.advance, { at: [x, 1.75], by: cells(2.5) }, () =>
        block(m, 0.8, 2.8, 1, 1, x),
      );
    // They leave through a gate.
    both((z) => block(m, 0.8, 4.4, 0.8, 0.4, 4, 2 * z));
    m.brick(3.2, 4.4, -2.4, 4.8, 5.5, 2.4);
    m.light(() => block(m, 3.9, 4.4, 0.5, 1.6, 4));
  },
  file(m) {
    m.brick(-1.8, 0, -2, 3.8, 6, -1);
    m.brick(-3.4, 0, -0.6, 2.4, 5, 0.6);
    m.brick(-3.4, 5, -0.6, 0.6, 6.9, 0.6);
    m.light(() => m.brick(0.6, 5, -0.4, 1.6, 6, 0.4));
    for (const [i, [y, r]] of [
      [5.4, -0.4],
      [3.9, 1.5],
      [2.6, 1.5],
      [1.3, 0.2],
    ].entries())
      lit(m, 0.18 * i, () => m.mark(-2.7, y, r, y + 0.45, 0.6));
  },
  folder(m) {
    m.brick(-4.3, 0, -2, 4.3, 5.6, -0.9);
    m.brick(-4.3, 5.6, -2, -0.9, 6.8, -0.9);
    m.light(
      () => hops(m, 0, () => m.brick(-3.5, 0.5, -0.8, 3.5, 5.6, -0.1)),
      0.8,
    );
    m.brick(-4.3, 0, 0, 4.3, 4.4, 1.6);
  },
  book(m) {
    let x = -4.6;
    for (const [i, [w, h]] of [
      [2, 6.2],
      [1.5, 4.9],
      [2.3, 6.9],
      [1.4, 5.6],
      [1.9, 4.6],
    ].entries()) {
      const [from, to] = [x, x + w];
      hops(m, 0.2 * i, () => {
        m.brick(from, 0, -2.4, to, h, 2.4);
        m.mark(from + 0.4, h - 1.5, to - 0.4, h - 1.1, 2.4);
        m.mark(from + 0.4, 0.8, to - 0.4, 1.2, 2.4, 0.5);
      });
      x = to;
    }
  },
  filter(m) {
    block(m, 5.2, 6.9, 4.4, 3);
    m.light(() => block(m, 6.9, 7, 3.6, 2.2), 0.6);
    block(m, 3.6, 5.2, 2.8, 2.1);
    block(m, 2, 3.6, 1.3);
    m.light(() =>
      m.moving(moves.drop, { at: [0, 1.25], by: cells(1) }, () =>
        block(m, 0.7, 1.8, 0.6),
      ),
    );
  },
  search(m) {
    m.brick(0.9, 1, -1, 2.9, 2.6, 1);
    m.brick(2.4, 0, -1, 4.4, 1.3, 1);
    m.wheel(-1, 4.1, 2.9, -1.1, 0.8);
    m.light(() => lit(m, 0, () => m.wheel(-1, 4.1, 2, 0.7, 1.1)), 0.45);
    m.mark(-1.9, 4.6, -0.9, 5, 1.1);
  },

  // Who does it.
  actor(m) {
    m.disc(0, 1.3, 3.5);
    m.disc(1.3, 3.5, 1.9);
    m.disc(3.5, 4.3, 2.7);
    m.light(() => lit(m, 0, () => m.disc(4.3, 4.8, 1.1)));
    hops(m, 0.1, () => m.disc(4.8, 7, 1.9));
  },
  agent(m) {
    block(m, 0, 1.5, 2.8, 2);
    m.light(() => block(m, 1.5, 2.1, 0.9));
    block(m, 2.1, 6.1, 3.5, 2.6);
    pair(m, 3.5, 3.1, -1, 4.5, 5.1, 1);
    for (const x of [-1.5, 1.5])
      m.moving(moves.look, { at: [x, 4.25] }, () =>
        m.mark(x - 0.6, 3.5, x + 0.6, 5, 2.6),
      );
    m.light(() => lit(m, 0, () => block(m, 6.1, 6.9, 0.4)));
  },
  model(m) {
    // A lattice of cells, some of which are awake.
    const places = [-2.4, 0, 2.4];
    for (const [i, x] of places.entries())
      for (const [j, y] of [0, 2.4, 4.8].entries())
        for (const [k, z] of places.entries())
          lit(m, (i + j + k) / 7, () => {
            const cube = () => block(m, y, y + 2, 1, 1, x, z);
            if ((i + 2 * j + k) % 4 === 1) m.light(cube);
            else cube();
          });
  },
  user(m) {
    person(m, 0, 0, 1);
  },
  team(m) {
    lit(m, 0.3, () => person(m, -2.9, -1.8, 0.6));
    lit(m, 0.6, () => person(m, 2.9, -1.8, 0.6));
    lit(m, 0, () => person(m, 0, 0.9, 0.82));
  },
  tool(m) {
    // An open spanner that holds a nut.
    block(m, 0, 3.3, 1.1, 1);
    block(m, 3.3, 4.9, 2.9, 1.3);
    pair(m, 1.2, 4.9, -1.3, 2.9, 7, 1.3);
    m.light(() => hops(m, 0, () => block(m, 4.9, 6.1, 0.8, 0.8)));
  },
  plug(m) {
    block(m, 0, 1.5, 0.7);
    block(m, 1.5, 4.7, 2.9, 2);
    m.light(() => {
      for (const x of [-1.4, 1.4])
        lit(m, 0, () => block(m, 4.7, 6.9, 0.5, 0.5, x));
    });
  },
  stage(m) {
    for (const [i, z] of [-1.2, 1.1, 3.1].entries())
      for (const [k, x] of [-3.6, -1.2, 1.2, 3.6].entries())
        hops(m, 0.12 * k + 0.15 * i, () =>
          block(m, 0, i ? 1 : 1.6, 1.2, i === 2 ? 0.9 : 1.15, x, z),
        );
    m.brick(-3.4, 1.8, -3.6, 3.4, 6.9, -2.6);
    m.mark(-2.6, 5.4, 1, 5.9, -2.6);
    m.mark(-2.6, 4.2, 2.4, 4.6, -2.6, 0.5);
    m.mark(-2.6, 3.2, 1.8, 3.6, -2.6, 0.5);
  },

  // What people see and hear.
  sound(m) {
    // The bars of a wave, like a voice on the tiles of a floor.
    for (const [z, all] of [
      [-1.1, [3.2, 5.2, 7, 5.8, 2.6]],
      [1.1, [1.4, 3, 2.2, 4.2, 1.6]],
    ])
      for (const [i, h] of all.entries()) {
        const x = 1.95 * (i - 2);
        const by = (0.31 * i + (z > 0 ? 0.17 : 0)) % 1;
        m.moving(moves.play, { at: [x, 0], by }, () => {
          block(m, 0, h - 0.5, 0.97, 1.05, x, z);
          m.light(() => block(m, h - 0.5, h, 0.97, 1.05, x, z));
        });
      }
  },
  microphone(m) {
    m.light(() => lit(m, 0, () => m.disc(2.6, 6.8, 1.6)));
    for (const y of [2.5, 4, 5.5]) m.disc(y, y + 1.25, 2);
    pair(m, 2.4, 1.6, -0.7, 3.3, 5, 0.7);
    block(m, 0.8, 1.6, 3.3, 0.7);
    block(m, 0, 0.8, 2.4, 1.8);
  },
  video(m) {
    block(m, 0, 0.7, 2.2, 1.4);
    m.brick(-5, 0.7, -1.1, 5, 7, 0.7);
    m.light(() =>
      lit(m, 0, () => {
        for (const [x, half] of [
          [-1.6, 1.9],
          [-0.8, 1.45],
          [0, 1],
          [0.8, 0.5],
        ])
          m.brick(x, 3.85 - half, 0.6, x + 0.95, 3.85 + half, 1.1);
      }),
    );
  },
  camera(m) {
    block(m, 0, 5, 4.7, 1.9);
    m.brick(-1.7, 5, -1.4, 1.7, 6.4, 1.4);
    m.brick(2.4, 5, -0.6, 3.8, 5.6, 0.8);
    m.wheel(0, 2.5, 2.2, 1.8, 2.8);
    m.light(() => lit(m, 0, () => m.wheel(0, 2.5, 1.2, 2.7, 3)));
    m.mark(3, 3.6, 3.9, 4.3, 1.9);
  },
  image(m) {
    m.brick(-5, 0, -1.2, 5, 6.9, 0.2);
    for (const [i, h] of [1.4, 2.8, 4.2, 2.8, 1.8, 3, 1.6].entries())
      m.brick(1.3 * i - 4.55, 0, 0.2, 1.3 * i - 3.25, h, 1.4);
    m.light(() => lit(m, 0, () => m.brick(2.2, 4.4, 0.2, 3.6, 5.8, 0.7)));
  },

  // What happens.
  message(m) {
    m.brick(-4.8, 0.2, -1.2, 4.8, 6.4, 1);
    // The edge of its flap.
    const flap = [
      [2, 3.6],
      [1, 2.6],
      [0, 1.6],
    ].map(([x, r]) => [x + 1, r + 1]);
    lit(m, 0, () =>
      steps(
        m,
        [
          [[-1.6, 1.6]],
          ...flap.toReversed().map(([x, r]) => [
            [-r, -x],
            [x, r],
          ]),
        ],
        2.8,
        0.75,
        1,
      ),
    );
  },
  event(m) {
    const s = 1.4;
    m.light(() =>
      lit(m, 0, () => {
        for (const [i, [x, r]] of [
          [-2.6, -0.6],
          [-1.9, 0.6],
          [-2.4, 2.6],
          [-0.6, 1.9],
          [0.6, 2.6],
        ].entries())
          m.brick(x, s * i, -1, r, s * (i + 1), 1);
      }),
    );
  },
  clock(m) {
    m.wheel(0, 3.5, 3.5, -1.4, 0.8);
    for (const [i, [x, y]] of [
      [0, 6.2],
      [2.7, 3.5],
      [0, 0.8],
      [-2.7, 3.5],
    ].entries())
      lit(m, 0.25 * i, () => m.mark(x - 0.3, y - 0.3, x + 0.3, y + 0.3, 0.8));
    m.light(() => {
      m.brick(-0.35, 3.2, 0.7, 0.35, 5.7, 1.2);
      m.brick(0.35, 3.2, 0.7, 2.2, 3.9, 1.2);
    });
  },
  calendar(m) {
    m.brick(-4.4, 0, -1.4, 4.4, 5.2, 0.6);
    m.brick(-4.4, 5.2, -1.6, 4.4, 6.9, 1);
    for (const x of [-2.2, 2.2]) m.mark(x - 0.4, 5.7, x + 0.4, 6.4, 1);
    for (const [row, y] of [3.6, 2.1, 0.6].entries())
      for (let i = 0; i < 4; i++)
        if (row < 2 || i < 3)
          lit(m, 0.09 * (4 * row + i), () => {
            const x = 2.05 * i - 3.1;
            const day = () => block(m, y, y + 1.2, 0.8, 0.4, x, 0.8);
            if (row === 1 && i === 2) m.light(day);
            else day();
          });
  },
  alert(m) {
    m.light(() =>
      m.moving(moves.sway, { by: cells(0.75) }, () => block(m, 0, 1.4, 1)),
    );
    block(m, 1.4, 2.5, 4, 2.6);
    block(m, 2.5, 5.7, 2.7, 2);
    block(m, 5.7, 6.2, 1.6, 1.3);
    m.light(() => lit(m, 0, () => block(m, 6.2, 7, 0.6)));
  },
  flag(m) {
    m.brick(-4.4, 0, -1.3, -1.8, 0.9, 1.3);
    m.brick(-3.5, 0.9, -0.4, -2.7, 7, 0.4);
    for (let i = 0; i < 6; i++) {
      const [k, row] = [i % 3, Math.floor(i / 3)];
      hops(m, 0.15 * k, () => {
        const tile = () =>
          m.brick(
            2.2 * k - 2.6,
            3 + 1.95 * row,
            -0.5,
            2.2 * k - 0.4,
            4.95 + 1.95 * row,
            0.5,
          );
        if ((k + row) % 2) m.light(tile);
        else tile();
      });
    }
  },
  decision(m) {
    // A diamond in steps, with the way through it.
    for (const [i, half] of [1, 2.2, 3.4, 4.6, 3.4, 2.2, 1].entries())
      m.moving(moves.spread, { by: 0.13 * i }, () =>
        block(m, i, i + 1, half, 1.2),
      );
    m.moving(moves.spread, { by: 0.39 }, () =>
      steps(m, [[[-0.7, 0.7]], [[-1.6, 1.6]], [[-0.7, 0.7]]], 2.1, 0.93, 1.2),
    );
  },
  test(m) {
    block(m, 0, 1.3, 3.8, 2.2);
    m.light(() => lit(m, 0, () => block(m, 1.3, 2.3, 3.2, 1.9)));
    block(m, 2.3, 3.4, 2.3, 1.6);
    block(m, 3.4, 6.1, 1.2, 1.1);
    block(m, 6.1, 7, 1.9, 1.5);
  },

  // What keeps it safe.
  lock(m) {
    hops(m, 0, () => {
      pair(m, 1.2, 4, -0.7, 2.5, 5.7, 0.7);
      block(m, 5.7, 7, 2.5, 0.7);
    });
    block(m, 0, 4, 3.6, 2.1);
    m.light(() => lit(m, 0, () => m.brick(-0.5, 1.2, 2, 0.5, 3, 2.3)));
  },
  key(m) {
    m.brick(-1, 3, -0.8, 5, 4.4, 0.8);
    m.brick(1.6, 1.7, -0.8, 2.9, 3, 0.8);
    m.brick(3.7, 1, -0.8, 5, 3, 0.8);
    m.wheel(-2.4, 3.7, 2.6, -1.1, 1.1);
    m.light(() => lit(m, 0, () => m.wheel(-2.4, 3.7, 1.2, 1, 1.4)));
  },
  shield(m) {
    const outline = (s) =>
      [
        [-0.6, 0],
        [0.6, 0],
        [3.9, 3.3],
        [3.9, 7],
        [-3.9, 7],
        [-3.9, 3.3],
      ].map(([x, y]) => [s * x, 3.9 + s * (y - 3.9)]);
    m.panel(outline(1), -1.3, 0.5);
    m.panel(outline(0.74), 0.5, 1.1);
    lit(m, 0, () =>
      steps(
        m,
        [
          [[-1, 0.4]],
          [
            [-1.9, -0.5],
            [0, 1.1],
          ],
          [[0.7, 1.8]],
          [[1.4, 2.5]],
        ],
        2.4,
        0.8,
        1.1,
      ),
    );
  },
  wall(m) {
    m.light(() => block(m, 0, 6.7, 4.7, 0.9), 0.7);
    for (let row = 0; row < 4; row++)
      for (const [x, r] of row % 2
        ? [
            [-5, -3.4],
            [-3.4, 0],
            [0, 3.4],
            [3.4, 5],
          ]
        : [
            [-5, -1.7],
            [-1.7, 1.7],
            [1.7, 5],
          ])
        m.moving(moves.slide, { by: 0.17 * row + 0.05 * (x + 5) }, () =>
          m.brick(x, 1.72 * row, -1.5, r, 1.72 * row + 1.72, 1.5),
        );
  },

  // Where people work with it.
  web(m) {
    m.light(() => lit(m, 0, () => m.disc(0.4, 6.5, 2)), 0.9);
    for (const [i, r] of [2.3, 3.5, 4, 3.5, 2.3].entries())
      m.disc(1.38 * i, 1.38 * i + 1.2, r);
  },
  browser(m) {
    m.brick(-4.9, 0, -1.2, 4.9, 5.2, 0.6);
    m.brick(-4.9, 5.2, -1.4, 4.9, 6.9, 1);
    for (const x of [-4, -3, -2]) m.mark(x - 0.3, 5.75, x + 0.3, 6.35, 1);
    m.brick(-4.2, 0.7, 0.6, -1.6, 4.6, 1);
    for (const [i, [y, r]] of [
      [3.9, 4],
      [2.6, 2.6],
      [1.3, 3.4],
    ].entries())
      lit(m, 0.2 * i, () => m.mark(-0.8, y, r, y + 0.5, 0.6));
  },
  terminal(m) {
    m.brick(-4.8, 0, -1.6, 4.8, 6.9, 0.7);
    steps(
      m,
      [
        [[-3.6, -2.5]],
        [[-2.9, -1.8]],
        [[-2.2, -1.1]],
        [[-2.9, -1.8]],
        [[-3.6, -2.5]],
      ],
      1.6,
      0.75,
      0.7,
    );
    lit(m, 0, () => m.mark(-0.4, 1.6, 2.4, 2.35, 0.7));
  },
  desktop(m) {
    block(m, 0, 0.7, 2.6, 1.8);
    block(m, 0.7, 2, 0.7, 0.6);
    m.brick(-5, 2, -0.9, 5, 7, 0.6);
    lit(m, 0, () => m.mark(-4.2, 2.8, 4.2, 6.2, 0.6, 0.35));
  },
  phone(m) {
    m.brick(-2.3, 0, -0.8, 2.3, 7, 0.6);
    lit(m, 0, () => m.mark(-1.6, 1.3, 1.6, 6.3, 0.6, 0.35));
    m.mark(-0.5, 0.5, 0.5, 0.8, 0.6);
  },
  code(m) {
    const left = ["..##", ".##.", "##..", ".##.", "..##"];
    drawn(m, left, [-5, 0.3], [0.9, 1.25], 1.2);
    drawn(m, left.map(turnedBack), [1.4, 0.3], [0.9, 1.25], 1.2);
    m.light(() =>
      lit(m, 0, () =>
        drawn(
          m,
          ["..#", "..#", ".#.", ".#.", "#..", "#.."],
          [-1.05, 0],
          [0.7, 1.12],
          0.7,
        ),
      ),
    );
  },
  repository(m) {
    m.light(() => {
      block(m, 2.1, 4.7, 0.25, 0.25, -2.6);
      m.brick(-2.35, 3.1, -0.25, 2.85, 3.6, 0.25);
      block(m, 3.6, 4.7, 0.25, 0.25, 2.6);
    }, 0.8);
    for (const [i, [x, y]] of [
      [-2.6, 0],
      [-2.6, 4.7],
      [2.6, 4.7],
    ].entries())
      lit(m, 0.3 * i, () => block(m, y, y + 2.2, 1.6, 1.4, x));
  },
  settings(m) {
    for (const [i, [x, y]] of [
      [-3.3, 3.9],
      [0, 1.2],
      [3.3, 4.8],
    ].entries()) {
      block(m, 0, 7, 0.4, 0.4, x);
      hops(m, 0.3 * i, () => {
        block(m, y, y + 1.7, 1.4, 1.2, x);
        m.mark(x - 0.8, y + 0.7, x + 0.8, y + 1, 1.2);
      });
    }
  },

  // What it amounts to.
  gauge(m) {
    // The cells of a dial. Those up to its value are lit.
    for (const [i, [x, y]] of [
      [-3.9, 0],
      [-3.9, 2.1],
      [-2.2, 4.1],
      [0, 4.8],
      [2.2, 4.1],
      [3.9, 2.1],
      [3.9, 0],
    ].entries())
      lit(m, 0.1 * i, () => {
        const cell = () => block(m, y, y + 2, 1.05, 1.2, x);
        if (i < 5) m.light(cell);
        else cell();
      });
    block(m, 0, 1.5, 1.7, 1.4);
    m.light(() => block(m, 1.5, 3.9, 0.3, 0.3));
  },
  chart(m) {
    for (const [i, h] of [2, 3.7, 3, 6.9].entries()) {
      const x = 2.45 * i - 3.68;
      m.moving(moves.play, { at: [x, 0], by: 0.23 * i }, () => {
        block(m, 0, h - 0.6, 1.2, 1.9, x);
        m.light(() => block(m, h - 0.6, h, 1.2, 1.9, x));
      });
    }
  },
  payment(m) {
    block(m, 0, 0.8, 2.8, 1.3);
    m.brick(-5, 0.8, -0.7, 5, 6.9, 0.7);
    m.mark(-4.9, 4.7, 4.9, 5.7, 0.7, 0.45);
    lit(m, 0, () => m.light(() => m.brick(-4, 2.2, 0.6, -2, 3.7, 1)));
    m.mark(0.8, 2, 3.8, 2.4, 0.7, 0.7);
  },
  shop(m) {
    m.brick(-4.4, 0, -3, 4.4, 4, 0.4);
    m.mark(-3.6, 1.1, 0.4, 3.3, 0.4, 0.5);
    m.mark(1.4, 0, 3.4, 3.3, 0.4, 0.25);
    // An awning of stripes.
    for (let i = 0; i < 5; i++) {
      const stripe = () => m.brick(2 * i - 5, 4, -0.6, 2 * i - 3, 5.1, 2.6);
      lit(m, 0.12 * i, () => (i % 2 ? stripe() : m.light(stripe)));
    }
    m.brick(-3.4, 5.1, -2.6, 3.4, 6.7, -1.4);
  },
  home(m) {
    m.brick(-3.4, 0, -2.6, 3.4, 3.2, 2.4);
    m.mark(-0.7, 0, 0.7, 2.1, 2.4);
    lit(m, 0, () => m.mark(1.6, 1.2, 2.7, 2.3, 2.4, 0.6));
    block(m, 3.2, 4.5, 4.6, 3.2);
    block(m, 4.5, 5.7, 3, 3.2);
    block(m, 5.7, 6.9, 1.4, 3.2);
  },
  place(m) {
    m.wheel(0, 4.6, 2.4, -1.3, 1.1);
    m.light(() => lit(m, 0, () => m.wheel(0, 4.6, 1.1, 1, 1.4)));
    block(m, 1.2, 2.2, 1.6, 1.1);
    block(m, 0, 1.2, 0.8, 0.8);
  },
  company(m) {
    for (const [i, [x, r, h, back, front]] of [
      [-4.4, -1.2, 7, -2.8, 0.4],
      [-1.2, 1.8, 5, -3, 1.4],
      [1.8, 4.6, 3.4, -2.4, 2.2],
    ].entries()) {
      m.brick(x, 0, back, r, h, front);
      const middle = (x + r) / 2;
      for (let y = 0.8; y < h - 1; y += 1.4)
        for (const side of [-1, 1])
          if ((i + Math.round(y) + side) % 3)
            lit(m, (0.13 * y + 0.2 * i + 0.1 * side + 0.1) % 1, () =>
              m.mark(
                middle + 0.65 * side - 0.4,
                y,
                middle + 0.65 * side + 0.4,
                y + 0.6,
                front,
              ),
            );
    }
  },
};

/** A block with the figure of its kind on top. */
export function figuredMesh([w, h, d], figure) {
  const mesh = new Solid();
  mesh.at = [w / 2, h - blockLip, d / 2];
  mesh.scale = w / lattice;
  models[figure?.kind]?.(mesh);
  return blockMesh("box", w, h, d, mesh);
}
