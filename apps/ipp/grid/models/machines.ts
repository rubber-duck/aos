// What runs.
import { moves } from "../motion.ts";
import {
  arc,
  circle,
  gap,
  mirrored,
  panel,
  pill,
  rect,
  soft,
  type Figures,
} from "../solid.ts";
import type { Vec2 } from "../types.ts";

/** Six equal sides, flat at the foot. `r` is up to a corner. */
export const hexagon = (x: number, y: number, r: number, radius = 0) =>
  soft(
    Array.from({ length: 6 }, (_, i) => arc(x, y, r, 60 * i, 60 * i + 1)[0]),
    radius,
  );
const wheel = (x: number, y: number, r: number, far: number, teeth: number) => {
  const part = 360 / teeth;
  return Array.from({ length: teeth }, (_, i) => {
    const at = 90 + part * i;
    return [
      ...arc(x, y, far, at - 0.18 * part, at + 0.18 * part),
      ...arc(x, y, r, at + 0.28 * part, at + 0.72 * part),
    ];
  }).flat();
};

export const models = {
  service(m) {
    // The hexagon of a service, around its core.
    m.plate(hexagon(0, 3.3, 3.8, 0.5), -1.3, 1.3, [hexagon(0, 3.3, 2.4, 0.3)]);
    m.moving(moves.slide, {}, () =>
      m.light(() => m.plate(hexagon(0, 3.3, 1.75, 0.3), -1, 1)),
    );
  },
  server(m) {
    for (let i = 0; i < 3; i++) {
      const y = i * (1.95 + gap);
      m.slab(panel(-4.1, -2.6, 4.1, 2.6, 0.7), y, y + 1.95);
      m.moving(moves.light, { by: i / 3 }, () =>
        m.lamp(pill(-3, y + 0.7, -0.9, y + 1.25), 2.6, 0.15),
      );
    }
  },
  worker(m) {
    const at: Vec2 = [0, 3.5];
    m.moving(moves.turn, { at }, () =>
      m.plate(wheel(...at, 2.6, 3.5, 8), -1.1, 1.1, [circle(...at, 1.5)]),
    );
    m.light(() => m.plate(circle(...at, 1), -1.1, 1.1));
  },
  function(m) {
    // A lambda of two strokes.
    m.plate(
      [
        [-2.7, 7],
        [-0.9, 7],
        [3.6, 0],
        [1.8, 0],
      ],
      -1,
      1,
    );
    m.moving(moves.light, {}, () =>
      m.lamp(
        [
          [-3.6, 0],
          [-1.8, 0],
          [-0.3, 2.333],
          [-1.2, 3.733],
        ],
        -1,
        2,
      ),
    );
  },
  api(m) {
    const brace = soft([
      [-2, 7],
      [-3.9, 7, 1.5],
      [-3.9, 4.2, 0.5],
      [-4.9, 3.5, 0.2],
      [-3.9, 2.8, 0.5],
      [-3.9, 0, 1.5],
      [-2, 0],
      [-2, 1.2],
      [-2.7, 1.2, 0.4],
      [-2.7, 5.8, 0.4],
      [-2, 5.8],
    ]);
    m.plate(brace, -0.9, 0.9);
    m.plate(mirrored(brace), -0.9, 0.9);
    m.moving(moves.hop, {}, () => m.light(() => m.ball(0, 3.5, 0, 1.25)));
  },
  chip(m) {
    // The legs stop at the body, because one can look into it.
    for (const by of [-1.7, 0, 1.7]) {
      const y = 3.5 + by;
      m.plate(rect(-4.1, y - 0.4, -2.9 - gap, y + 0.4), -0.4, 0.4);
      m.plate(rect(2.9 + gap, y - 0.4, 4.1, y + 0.4), -0.4, 0.4);
      m.plate(rect(by - 0.4, 0, by + 0.4, 0.7 - gap), -0.4, 0.4);
      m.plate(rect(by - 0.4, 6.3 + gap, by + 0.4, 7), -0.4, 0.4);
    }
    m.plate(panel(-2.9, 0.7, 2.9, 6.3, 0.6), -1, 1);
    m.moving(moves.light, {}, () => m.lamp(panel(-1.3, 2.2, 1.3, 4.8, 0.3), 1));
  },
  container(m) {
    // Ribs between two rails, and doors at one end.
    for (const y of [0, 4.6]) m.plate(rect(-4.9, y, 4.9, y + 0.6), -2.2, 2.2);
    for (let i = 0; i < 7; i++) {
      const x = -4.9 + 1.02 * i;
      m.plate(rect(x, 0.6, x + 0.8, 4.6), -2.2, 2);
    }
    m.moving(moves.light, {}, () =>
      m.light(() => m.plate(rect(2.24, 0.6, 4.9, 4.6), -2.2, 2)),
    );
  },
  package(m) {
    // A box with a band around it.
    for (const side of [-1, 1])
      m.plate(
        rect(1.925 * side - 1.375, 0, 1.925 * side + 1.375, 5.8),
        -2.9,
        2.9,
      );
    m.moving(moves.light, {}, () =>
      m.lamp(rect(-0.55, 0, 0.55, 5.8), -2.9, 5.8),
    );
  },
} satisfies Figures;
