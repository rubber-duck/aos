// What keeps things.
import { moves } from "../motion.ts";
import {
  circle,
  gap,
  panel,
  pill,
  rect,
  soft,
  stroke,
  type Figures,
} from "../solid.ts";
import type { Vec2 } from "../types.ts";

export const models = {
  database(m) {
    // Three discs, and light in between.
    for (let i = 0; i < 3; i++) {
      const y = i * (1.95 + gap);
      m.moving(moves.light, { by: i / 3 }, () =>
        m.round([
          [3.6, y],
          [3.6, y + 1.95],
          [0, y + 1.95],
        ]),
      );
    }
    m.light(() =>
      m.round([
        [3.25, 0.5],
        [3.25, 6],
      ]),
    );
  },
  store(m) {
    // A box for the archive with its lid.
    m.slab(panel(-4.6, -2.6, 4.6, 2.6, 0.4), 4.2 + gap, 6.6);
    m.slab(panel(-4.1, -2.2, 4.1, 2.2, 0.4), 0, 4.2);
    m.moving(moves.light, {}, () => m.lamp(pill(-1.4, 2.2, 1.4, 3), 2.2, 0.2));
  },
  bucket(m) {
    m.round([
      [2.7, 0],
      [3.8, 6],
      [3.2, 6],
      [3.1, 5.4],
    ]);
    m.moving(moves.light, {}, () =>
      m.light(() =>
        m.round([
          [3.15, 5.4],
          [0, 5.4],
        ]),
      ),
    );
  },
  cache(m) {
    // A memory module.
    m.plate(
      soft([
        [-4.9, 0.6],
        [-0.8, 0.6],
        [-0.8, 1.4],
        [0.2, 1.4],
        [0.2, 0.6],
        [4.9, 0.6],
        [4.9, 6, 0.4],
        [-4.9, 6, 0.4],
      ]),
      -0.6,
      0.6,
    );
    for (let i = 0; i < 4; i++) {
      const x = -3.45 + 2.3 * i;
      m.moving(moves.light, { by: i / 4 }, () =>
        m.lamp(panel(x - 0.75, 2.6, x + 0.75, 4.9, 0.2), 0.6),
      );
    }
  },
  file(m) {
    // A page with one corner folded, and lines on it.
    m.plate(
      soft([
        [-2.8, 0, 0.5],
        [2.8, 0, 0.5],
        [2.8, 4.9],
        [0.7, 7],
        [-2.8, 7, 0.5],
      ]),
      -0.7,
      0.7,
    );
    for (const [i, r] of [1.6, 1.6, 0].entries())
      m.moving(moves.light, { by: i / 3 }, () =>
        m.lamp(pill(-1.7, 3.6 - 1.2 * i, r, 4.1 - 1.2 * i), 0.7, 0.2),
      );
  },
  folder(m) {
    m.plate(
      soft([
        [-4.4, 0, 0.4],
        [4.4, 0, 0.4],
        [4.4, 5.6, 0.4],
        [0, 5.6, 0.3],
        [-1, 6.6, 0.3],
        [-4.4, 6.6, 0.4],
      ]),
      -1.6,
      -0.8,
    );
    m.moving(moves.spread, { by: 1 }, () =>
      m.lamp(panel(-3.7, 0.3, 3.7, 5.1, 0.3), -0.3, 0.5),
    );
    m.plate(panel(-4.4, 0, 4.4, 4.2, 0.4), 0.7, 1.5);
  },
  book(m) {
    // Two covers with one back, and pages of light.
    m.slab(
      soft([
        [-2.9, -1.7, 0.9],
        [2.9, -1.7],
        [2.9, -1],
        [-1.9, -1, 0.3],
        [-1.9, 1, 0.3],
        [2.9, 1],
        [2.9, 1.7],
        [-2.9, 1.7, 0.9],
      ]),
      0,
      7,
    );
    m.moving(moves.light, {}, () =>
      m.light(() => {
        m.slab(rect(-1.7, -0.75, 2.5, 0.75), 0.3, 6.6);
        m.plate(
          [
            [0.7, 3.6],
            [1.3, 4.2],
            [1.9, 3.6],
            [1.9, 7],
            [0.7, 7],
          ],
          1.7,
          1.9,
        );
      }),
    );
  },
  filter(m) {
    m.round([
      [0.75, 1.7],
      [0.75, 3.2],
      [3.9, 6.1],
      [3.9, 7],
      [0, 7],
    ]);
    m.moving(moves.drop, { at: [0, 0.6], by: 0.15 }, () =>
      m.light(() => m.ball(0, 0.65, 0, 0.6)),
    );
  },
  search(m) {
    const at: Vec2 = [-0.8, 4.2];
    m.plate(circle(...at, 2.8), -0.7, 0.7, [circle(...at, 1.95)]);
    m.moving(moves.light, {}, () => m.lamp(circle(...at, 1.5), -0.2, 0.4));
    m.plate(
      stroke(
        [
          [1.45, 1.95],
          [2.95, 0.65],
        ],
        1.2,
        true,
      ),
      -0.6,
      0.6,
    );
  },
} satisfies Figures;
