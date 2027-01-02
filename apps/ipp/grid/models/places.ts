// Places, and what belongs to them.
import { cells, moves } from "../motion.ts";
import {
  arc,
  circle,
  gap,
  panel,
  pill,
  rect,
  soft,
  stroke,
  type Figures,
} from "../solid.ts";

export const models = {
  payment(m) {
    // A card.
    const [x, r, t] = [-4.9, 4.9, 6.3];
    m.plate(panel(x, 0, r, t, 0.8), -0.5, 0.5);
    m.dim(() => m.plate(rect(x, 4, r, 5.2), 0.5, 0.65), 0.2);
    m.moving(moves.light, {}, () =>
      m.lamp(panel(-3.9, 1, -1.8, 2.6, 0.3), 0.5),
    );
  },
  shop(m) {
    // An awning over a lit door.
    const wide = 2.35;
    m.plate(
      [
        [-2 * wide, 7],
        ...[0, 1, 2, 3].flatMap((i) =>
          arc((i - 1.5) * wide, 5.1, wide / 2, 180, 360),
        ),
        [2 * wide, 7],
      ],
      -1.7,
      2.4,
    );
    m.plate(rect(-4, 0, 4, 4.6), -1.7, 1.2);
    m.moving(moves.light, {}, () => m.lamp(rect(-1, 0, 1, 3), 1.2));
  },
  company(m) {
    // A tower and the house next to it.
    m.slab(panel(-3.6, -1.9, 0.8, 1.9, 0.3), 0, 7);
    m.slab(panel(0.8 + gap, -1.9, 4.2, 1.9, 0.3), 0, 3.6);
    for (let i = 0; i < 3; i++)
      m.moving(moves.light, { by: i / 3 }, () => {
        for (const x of [-2.3, -0.5])
          m.lamp(
            rect(x - 0.45, 1.2 + 1.8 * i, x + 0.45, 2.2 + 1.8 * i),
            1.9,
            0.15,
          );
      });
  },
  home(m) {
    m.plate(
      [
        [-3.2, 0],
        [3.2, 0],
        [3.2, 3.1],
        [0, 5.5],
        [-3.2, 3.1],
      ],
      -1.7,
      1.7,
    );
    m.plate(
      stroke(
        [
          [-4.3, 3.2],
          [0, 6.4],
          [4.3, 3.2],
        ],
        0.85,
      ),
      -2.2,
      2.2,
    );
    m.moving(moves.light, {}, () =>
      m.lamp(
        soft([
          [-0.9, 0],
          [0.9, 0],
          [0.9, 2.7, 0.9],
          [-0.9, 2.7, 0.9],
        ]),
        1.7,
      ),
    );
  },
  place(m) {
    // A pin on a map.
    const [y, r] = [4.4, 2.6];
    const at = (Math.asin(r / y) * 180) / Math.PI;
    m.plate([[0, 0], ...arc(0, y, r, -at, 180 + at)], -1, 1, [
      circle(0, y, 1.4),
    ]);
    m.moving(moves.light, {}, () =>
      m.light(() => m.plate(circle(0, y, 0.95), -0.8, 0.8)),
    );
  },
  settings(m) {
    // Three sliders.
    for (const [i, x] of [-1.9, 2.1, -0.3].entries()) {
      const y = 1.2 + 2.3 * i;
      m.plate(pill(-4.8, y - 0.35, 4.8, y + 0.35), -0.35, 0.35);
      m.moving(moves.sway, { by: cells(0.8 + 0.3 * i) }, () =>
        m.light(() => m.plate(circle(x, y, 1), -0.8, 0.8)),
      );
    }
  },
} satisfies Figures;
