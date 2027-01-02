// What is heard and seen, and what it is shown on.
import { moves } from "../motion.ts";
import {
  arc,
  circle,
  panel,
  pill,
  rect,
  soft,
  stroke,
  type Figures,
} from "../solid.ts";

export const models = {
  sound(m) {
    // The same bars that show a voice in AOS.
    for (const [i, high] of [2.2, 4.6, 7, 4.6, 2.2].entries()) {
      const x = -4 + 2 * i;
      m.moving(moves.play, { at: [x, 3.5], by: 0.23 * i }, () => {
        const bar = () =>
          m.plate(
            pill(x - 0.65, 3.5 - high / 2, x + 0.65, 3.5 + high / 2),
            -0.65,
            0.65,
          );
        if (i === 2) m.light(bar);
        else bar();
      });
    }
  },
  microphone(m) {
    m.moving(moves.light, {}, () =>
      m.light(() =>
        m.round([...arc(0, 4.1, 1.4, -90, 0), ...arc(0, 5.6, 1.4, 0, 90)]),
      ),
    );
    m.plate(stroke(arc(0, 4.1, 2.4, 180, 360), 0.7), -0.35, 0.35);
    m.round([
      [2, 0],
      [2, 0.5],
      [0.35, 0.5],
      [0.35, 1.5],
    ]);
  },
  video(m) {
    m.plate(panel(-4.7, 0, 4.7, 6.4, 1.3), -1.1, 1.1);
    m.moving(moves.slide, {}, () =>
      m.lamp(
        soft(
          [
            [-1.2, 1.3],
            [2.2, 3.2],
            [-1.2, 5.1],
          ],
          0.3,
        ),
        1.1,
      ),
    );
  },
  camera(m) {
    m.plate(
      soft([
        [-4.6, 0, 0.9],
        [4.6, 0, 0.9],
        [4.6, 5.3, 0.9],
        [2.2, 5.3, 0.2],
        [1.5, 6.5, 0.3],
        [-1.5, 6.5, 0.3],
        [-2.2, 5.3, 0.2],
        [-4.6, 5.3, 0.9],
      ]),
      -1.3,
      1.1,
    );
    m.plate(circle(0, 2.8, 2), 1.1, 2, [circle(0, 2.8, 1.35)]);
    m.moving(moves.light, {}, () => m.lamp(circle(0, 2.8, 0.95), 1.1, 0.5));
  },
  image(m) {
    m.plate(panel(-4.7, 0, 4.7, 6.8, 0.8), -0.9, 0.9, [
      panel(-3.9, 0.8, 3.9, 6, 0.3),
    ]);
    m.dim(() => m.plate(rect(-3.9, 0.8, 3.9, 6), -0.9, -0.5));
    m.plate(
      soft([
        [-3.9, 0.8],
        [3.9, 0.8],
        [3.9, 1.6],
        [2.1, 3.2, 0.4],
        [0.9, 2.2, 0.3],
        [-1.4, 4.4, 0.4],
        [-3.9, 2],
      ]),
      -0.5,
      0.3,
    );
    m.moving(moves.light, {}, () => m.lamp(circle(2, 4.6, 0.75), -0.5, 0.6));
  },
  message(m) {
    // A bubble in which somebody writes.
    m.plate(
      soft([
        [-3.4, 0, 0.2],
        [-1.2, 1.6, 0.2],
        [4.6, 1.6, 1.5],
        [4.6, 7, 1.5],
        [-4.6, 7, 1.5],
        [-4.6, 1.6, 1.2],
        [-3.4, 1.6],
      ]),
      -1,
      1,
    );
    for (const [i, x] of [-2, 0, 2].entries())
      m.moving(moves.hop, { by: 0.2 * i }, () =>
        m.lamp(circle(x, 4.3, 0.6), 1),
      );
  },
  phone(m) {
    m.plate(panel(-2.2, 0, 2.2, 7, 0.8), -0.6, 0.6, [
      panel(-1.75, 0.45, 1.75, 6.55, 0.4),
    ]);
    m.moving(moves.light, {}, () =>
      m.light(
        () => m.plate(panel(-1.75, 0.45, 1.75, 6.55, 0.4), -0.6, 0.3),
        0.55,
      ),
    );
  },
  desktop(m) {
    m.plate(panel(-4.8, 1.7, 4.8, 7, 0.6), -0.6, 0.6, [
      panel(-4.3, 2.2, 4.3, 6.5, 0.2),
    ]);
    m.moving(moves.light, {}, () =>
      m.light(() => m.plate(panel(-4.3, 2.2, 4.3, 6.5, 0.2), -0.6, 0.3), 0.55),
    );
    m.plate(rect(-0.7, 0.5, 0.7, 1.7), -0.4, 0.4);
    m.slab(panel(-2.2, -1.3, 2.2, 1.3, 0.6), 0, 0.5);
  },
} satisfies Figures;
