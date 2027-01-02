// What time it is, how something goes, and what comes of it.
import { moves } from "../motion.ts";
import {
  arc,
  circle,
  gap,
  panel,
  pill,
  soft,
  stroke,
  type Figures,
} from "../solid.ts";
import type { Vec2 } from "../types.ts";

export const models = {
  clock(m) {
    const at: Vec2 = [0, 3.5];
    m.plate(circle(...at, 3.5), -1, 1, [circle(...at, 2.75)]);
    m.dim(() => m.plate(circle(...at, 2.75), -1, 0));
    m.light(() => {
      m.plate(pill(-0.3, 3.2, 1.9, 3.8), 0, 0.35);
      m.moving(moves.hand, { at }, () =>
        m.plate(pill(-0.3, 3.2, 0.3, 5.7), 0.35, 0.7),
      );
    });
  },
  calendar(m) {
    m.plate(
      soft([
        [-4, 4.4 + gap],
        [4, 4.4 + gap],
        [4, 6.5, 0.7],
        [-4, 6.5, 0.7],
      ]),
      -1,
      1,
    );
    m.plate(
      soft([
        [-4, 0, 0.7],
        [4, 0, 0.7],
        [4, 4.4],
        [-4, 4.4],
      ]),
      -1,
      1,
    );
    for (const x of [-2, 2]) m.plate(pill(x - 0.4, 5.6, x + 0.4, 7), -0.4, 0.4);
    m.moving(moves.slide, {}, () => m.lamp(panel(1, 0.9, 2.9, 2.8, 0.25), 1));
  },
  alert(m) {
    // A bell.
    m.plate(circle(0, 6.4, 0.6), -0.6, 0.6);
    m.moving(moves.sway, { by: 0.15 }, () =>
      m.light(() => m.plate(circle(0, 1.1, 1.1), -0.7, 0.7)),
    );
    m.plate(
      soft([
        [-3.6, 1.6, 0.4],
        [3.6, 1.6, 0.4],
        [3.6, 2.4, 0.5],
        [2.5, 3.3, 0.8],
        [2.5, 6.5, 2.5],
        [-2.5, 6.5, 2.5],
        [-2.5, 3.3, 0.8],
        [-3.6, 2.4, 0.5],
      ]),
      -1.2,
      1.2,
    );
  },
  flag(m) {
    m.round(
      [
        [0.4, 0],
        [0.4, 7],
        [0, 7],
      ],
      -3,
    );
    m.moving(moves.light, {}, () =>
      m.lamp(
        [
          [-2.6 + gap / 2, 2.9],
          [4.2, 2.9],
          [3, 4.75],
          [4.2, 6.6],
          [-2.6 + gap / 2, 6.6],
        ],
        -0.4,
        0.8,
      ),
    );
  },
  decision(m) {
    // The sign for it in every flow chart.
    const diamond = (r: number, radius: number) =>
      soft(
        [
          [0, 3.5 - r],
          [r, 3.5],
          [0, 3.5 + r],
          [-r, 3.5],
        ],
        radius,
      );
    m.plate(diamond(3.6, 0.3), -1.2, 1.2, [diamond(2.2, 0.15)]);
    m.moving(moves.slide, {}, () =>
      m.light(() => m.plate(diamond(1.5, 0.15), -0.9, 0.9)),
    );
  },
  test(m) {
    // A flask that is filled with light.
    m.moving(moves.light, {}, () =>
      m.light(() =>
        m.round([
          [3.5, 0],
          [2.55, 2.1],
          [0, 2.1],
        ]),
      ),
    );
    m.round([
      [2.32, 2.6],
      [1, 5.5],
      [1, 6.2],
      [1.5, 6.2],
      [1.5, 7],
      [0, 7],
    ]);
  },
  gauge(m) {
    const at: Vec2 = [0, 1.3];
    m.plate(stroke(arc(...at, 3.9, 180, 0), 1.4), -1, 1);
    m.moving(moves.swing, { at, by: 0.45 }, () =>
      m.light(() => m.plate(stroke([at, [1.65, 3.9]], 0.9, true), -0.35, 0.45)),
    );
  },
  chart(m) {
    for (const [i, high] of [2.6, 4.7, 6.8].entries()) {
      const x = -3.1 + 3.1 * i;
      m.moving(moves.play, { at: [x, 0], by: 0.3 * i }, () => {
        const column = () =>
          m.slab(panel(x - 1.2, -1.2, x + 1.2, 1.2, 0.4), 0, high);
        if (i === 2) m.light(column);
        else column();
      });
    }
  },
} satisfies Figures;
