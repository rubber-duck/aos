// What protects, and what is written and run.
import { moves } from "../motion.ts";
import {
  arc,
  circle,
  gap,
  mirrored,
  panel,
  pill,
  soft,
  stroke,
  type Figures,
} from "../solid.ts";
import type { Vec2 } from "../types.ts";

export const models = {
  lock(m) {
    m.moving(moves.hop, {}, () =>
      m.plate(
        stroke(
          soft(
            [
              [-1.9, 3],
              [-1.9, 6.45, 1.9],
              [1.9, 6.45, 1.9],
              [1.9, 3],
            ],
            0,
            true,
          ),
          1,
        ),
        -0.5,
        0.5,
      ),
    );
    m.plate(panel(-3.2, 0, 3.2, 4.2, 0.9), -1.5, 1.5);
    m.light(() => {
      m.plate(circle(0, 2.5, 0.75), 1.5, 1.7);
      m.plate(pill(-0.35, 0.9, 0.35, 2.4), 1.5, 1.7);
    });
  },
  key(m) {
    const at: Vec2 = [-2.6, 3.7];
    m.moving(moves.slide, {}, () => {
      m.plate(
        soft([
          ...arc(...at, 2.2, 13, 347),
          [2.1, 3.2],
          [2.1, 1.7, 0.15],
          [3, 1.7, 0.15],
          [3, 3.2],
          [3.9, 3.2],
          [3.9, 1.3, 0.15],
          [4.8, 1.3, 0.15],
          [4.8, 4.2, 0.4],
        ]),
        -0.6,
        0.6,
        [circle(...at, 1.3)],
      );
      m.light(() => m.plate(circle(...at, 0.85), -0.5, 0.5));
    });
  },
  shield(m) {
    m.plate(
      soft([
        [-3.4, 6.4, 0.5],
        [-3.4, 2.4, 3.2],
        [0, 0, 0.6],
        [3.4, 2.4, 3.2],
        [3.4, 6.4, 0.5],
        [0, 7, 1.5],
      ]),
      -1,
      1,
    );
    m.moving(moves.slide, {}, () =>
      m.lamp(
        stroke(
          [
            [-1.7, 3.6],
            [-0.4, 2.3],
            [1.9, 4.6],
          ],
          0.9,
        ),
        1,
      ),
    );
  },
  wall(m) {
    // Bricks, and light in the joints.
    const rows = [[-1.7, 1.7], [0], [-1.7, 1.7]];
    for (const [i, cuts] of rows.entries()) {
      const y = i * 2.3;
      const ends = [-5.05, ...cuts, 5.05];
      for (const [j, x] of ends.slice(0, -1).entries())
        m.moving(moves.light, { by: 0.25 * i + 0.1 * j }, () =>
          m.plate(
            panel(x + 0.15, y, ends[j + 1] - 0.15, y + 2, 0.25),
            -1.3,
            1.3,
          ),
        );
    }
    m.light(() => m.plate(panel(-4.6, 0.3, 4.6, 6.3, 0.1), -1, 1.1), 0.8);
  },
  browser(m) {
    // A window with its bar.
    m.plate(
      soft([
        [-4.7, 4.7 + gap],
        [4.7, 4.7 + gap],
        [4.7, 6.8, 0.8],
        [-4.7, 6.8, 0.8],
      ]),
      -0.8,
      0.8,
    );
    m.plate(
      soft([
        [-4.7, 0, 0.8],
        [4.7, 0, 0.8],
        [4.7, 4.7],
        [-4.7, 4.7],
      ]),
      -0.8,
      0.8,
    );
    for (const [i, x] of [-3.7, -2.5, -1.3].entries())
      m.moving(moves.light, { by: i / 3 }, () =>
        m.lamp(circle(x, 6, 0.38), 0.8, 0.2),
      );
  },
  terminal(m) {
    m.plate(panel(-4.7, 0, 4.7, 6.6, 0.8), -0.9, 0.9);
    m.lamp(
      stroke(
        [
          [-3.1, 5],
          [-1.4, 3.3],
          [-3.1, 1.6],
        ],
        0.8,
      ),
      0.9,
    );
    m.moving(moves.light, {}, () => m.lamp(pill(-0.4, 1.3, 2.6, 2.05), 0.9));
  },
  code(m) {
    const bracket = stroke(
      [
        [-2.4, 6.1],
        [-4.2, 3.5],
        [-2.4, 0.9],
      ],
      1.1,
    );
    m.plate(bracket, -0.8, 0.8);
    m.plate(mirrored(bracket), -0.8, 0.8);
    m.moving(moves.light, {}, () =>
      m.lamp(
        [
          [-1.4, 0],
          [-0.2, 0],
          [1.4, 7],
          [0.2, 7],
        ],
        -0.8,
        1.6,
      ),
    );
  },
  repository(m) {
    // A trunk with one branch.
    const nodes: Vec2[] = [
      [-2.6, 1.3],
      [-2.6, 5.7],
      [2.6, 5.7],
    ];
    m.plate(stroke([nodes[0], nodes[1]], 0.7), -0.35, 0.35);
    m.plate(
      stroke(
        soft(
          [
            [2.6, 5],
            [2.6, 3.1, 1.6],
            [-2.3, 3.1],
          ],
          0,
          true,
        ),
        0.7,
      ),
      -0.35,
      0.35,
    );
    for (const [i, at] of nodes.entries())
      m.moving(moves.light, { by: i / 3 }, () => {
        const node = () => m.plate(circle(...at, 1.3), -0.8, 0.8);
        if (i === 2) m.light(node);
        else node();
      });
  },
} satisfies Figures;
