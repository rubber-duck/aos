// Who takes part: people, agents, and what they use and do.
import { cells, moves } from "../motion.ts";
import {
  arc,
  circle,
  panel,
  pill,
  rect,
  soft,
  type Figures,
} from "../solid.ts";
import type { Vec2 } from "../types.ts";
import { hexagon } from "./machines.ts";

/** A bust as an outline: the head, and the shoulders below it. */
const bust = (x: number, y: number, size: number) => ({
  head: circle(x, y + 5.2 * size, 1.7 * size),
  body: soft(
    [
      [x - 3.3 * size, y],
      [x + 3.3 * size, y],
      [x + 3.3 * size, y + 3 * size, 2.6 * size],
      [x - 3.3 * size, y + 3 * size, 2.6 * size],
    ],
    0,
  ),
});
/** A star with four points and hollow sides, `r` cells to each of them. */
const spark = (x: number, y: number, r: number) =>
  Array.from({ length: 64 }, (_, i): Vec2 => {
    const at = (i * Math.PI) / 32;
    const reach = (n: number) => Math.sign(n) * Math.abs(n) ** 2.6;
    return [x + r * reach(Math.cos(at)), y + r * reach(Math.sin(at))];
  });

export const models = {
  agent(m) {
    // A head with two eyes.
    m.plate(panel(-3.9, 0, 3.9, 6.2, 1.7), -2.4, 2.4);
    for (const x of [-1.5, 1.5])
      m.moving(moves.look, { at: [x, 3.2] }, () =>
        m.lamp(pill(x - 0.55, 2, x + 0.55, 4.4), 2.4),
      );
  },
  actor(m) {
    // An open box of glass, and the message that falls into it.
    const wall = (r: number) => panel(-r, -r, r, r, 0.35 * r - 0.3);
    m.slab(wall(3.1), 0, 4.4, [wall(2.5)]);
    m.slab(wall(2.5), 0, 0.5);
    m.moving(moves.drop, { at: [0, 6.2], by: cells(3) }, () =>
      m.light(() => m.slab(wall(1.9), 5.7, 6.7)),
    );
  },
  model(m) {
    // The spark of an idea, and a small one next to it.
    m.moving(moves.light, {}, () => m.lamp(spark(-0.9, 3.4, 3.4), -0.8, 1.6));
    m.moving(moves.light, { by: 0.4 }, () =>
      m.lamp(spark(3.2, 5.7, 1.3), -0.8, 1.6),
    );
  },
  user(m) {
    const { head, body } = bust(0, 0, 1);
    m.plate(body, -1.2, 1.2);
    m.moving(moves.hop, {}, () => m.light(() => m.plate(head, -1.2, 1.2)));
  },
  team(m) {
    for (const [i, x] of [-2.9, 2.9].entries()) {
      const { head, body } = bust(x, 0, 0.62);
      m.plate(body, -2, -0.6);
      m.moving(moves.hop, { by: 0.3 + 0.3 * i }, () => m.plate(head, -2, -0.6));
    }
    const { head, body } = bust(0, 0, 0.88);
    m.plate(body, 0, 1.8);
    m.moving(moves.hop, {}, () => m.light(() => m.plate(head, 0, 1.8)));
  },
  tool(m) {
    // A spanner with a nut.
    const [y, r] = [4.7, 2.5];
    const degrees = (sine: number) => (Math.asin(sine) * 180) / Math.PI;
    const [neck, jaw] = [degrees(0.95 / r), degrees(1.2 / r)];
    m.plate(
      soft([
        ...arc(0, 1.15, 1.15, 180 + 35, 360 - 35),
        [0.95, 1.6],
        ...arc(0, y, r, -90 + neck, 90 - jaw),
        [1.2, 4.1, 0.2],
        [-1.2, 4.1, 0.2],
        ...arc(0, y, r, 90 + jaw, 270 - neck),
        [-0.95, 1.6],
      ]),
      -1,
      1,
    );
    m.moving(moves.hop, {}, () =>
      m.light(() => m.plate(hexagon(0, 5.35, 1, 0.1), -1, 1)),
    );
  },
  stage(m) {
    // A small floor with a page at its back, and a figure in front of it.
    for (const column of [-1, 0, 1])
      for (const row of [0, 1]) {
        const [x, z] = [2.8 * column - 1.25, 2.8 * row - 2.65];
        m.slab(rect(x, z, x + 2.5, z + 2.5), 0, 0.9);
      }
    m.plate(rect(-3.9, 1.6, 3.9, 7), -2.1, -1.6);
    m.lamp(rect(-3.1, 5.6, 0.6, 6.2), -1.6, 0.1);
    m.moving(moves.hop, {}, () =>
      m.light(() => m.slab(rect(1.75, 0.35, 3.65, 2.25), 1, 2.9)),
    );
  },
  event(m) {
    // A bolt.
    m.moving(moves.light, {}, () =>
      m.lamp(
        [
          [1.5, 7],
          [-2.9, 2.9],
          [-0.35, 2.9],
          [-1.5, 0],
          [2.9, 4.1],
          [0.35, 4.1],
        ],
        -0.9,
        1.8,
      ),
    );
  },
} satisfies Figures;
