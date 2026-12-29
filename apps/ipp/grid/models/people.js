// Who takes part: people, agents, and what they use and do.
import { moves } from "../motion.js";
import { arc, circle, panel, pill, soft } from "../solid.js";
import { hexagon } from "./machines.js";

/** A bust as an outline: the head, and the shoulders below it. */
const bust = (x, y, size) => ({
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
const spark = (x, y, r) =>
  Array.from({ length: 64 }, (_, i) => {
    const at = (i * Math.PI) / 32;
    const reach = (n) => Math.sign(n) * Math.abs(n) ** 2.6;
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
    // A pawn.
    m.round([
      [3, 0],
      [3, 0.9],
      ...soft(
        [
          [2.5, 0.9],
          [1.1, 2, 3],
          [0.95, 3.6],
        ],
        0,
        true,
      ),
      [0, 3.6],
    ]);
    m.moving(moves.hop, {}, () => m.light(() => m.ball(0, 5.2, 0, 1.75)));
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
    const degrees = (sine) => (Math.asin(sine) * 180) / Math.PI;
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
    // Two round steps, and what is shown on them.
    for (const [r, y] of [
      [4, 0],
      [2.8, 1.2],
    ])
      m.round([
        [r, y],
        [r, y + 1.2],
        [0, y + 1.2],
      ]);
    m.moving(moves.hop, {}, () => m.light(() => m.ball(0, 4.6, 0, 1.8)));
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
};
