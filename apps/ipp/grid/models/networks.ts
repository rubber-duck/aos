// What connects.
import { cells, moves } from "../motion.ts";
import {
  arc,
  circle,
  panel,
  pill,
  soft,
  stroke,
  type Figures,
} from "../solid.ts";
import type { Vec2 } from "../types.ts";
import { hexagon } from "./machines.ts";

type Circle = [x: number, y: number, r: number];
/** An outline around circles from the left to the right, on one level foot. */
function heap(circles: Circle[]) {
  const angle = ([x, y]: Vec2 | Circle, [u, v]: Vec2) =>
    (Math.atan2(v - y, u - x) * 180) / Math.PI;
  // Where each of them crosses the next one further up.
  const cuts = circles.slice(1).map(([u, v, s], i): Vec2 => {
    const [x, y, r] = circles[i];
    const [dx, dy] = [u - x, v - y];
    const d = Math.hypot(dx, dy);
    const along = (d * d + r * r - s * s) / (2 * d);
    const up = Math.sqrt(r * r - along * along);
    return [x + (along * dx - up * dy) / d, y + (along * dy + up * dx) / d];
  });
  return circles
    .map((c, i) =>
      arc(
        ...c,
        cuts[i] ? angle(c, cuts[i]) : -90,
        i ? angle(c, cuts[i - 1]) : 270,
      ),
    )
    .reverse()
    .flat();
}

export const models = {
  gateway(m) {
    m.plate(
      soft([
        [-4.1, 0],
        [-4.1, 7, 4.1],
        [4.1, 7, 4.1],
        [4.1, 0],
        [2.5, 0],
        [2.5, 5.4, 2.5],
        [-2.5, 5.4, 2.5],
        [-2.5, 0],
      ]),
      -1.5,
      1.5,
    );
    m.moving(moves.slide, {}, () =>
      m.lamp(
        soft([
          [-2, 0],
          [2, 0],
          [2, 4.9, 2],
          [-2, 4.9, 2],
        ]),
        -0.4,
        0.6,
      ),
    );
  },
  router(m) {
    // A flat box with two antennas.
    m.slab(panel(-4.6, -2.4, 4.6, 2.4, 1.2), 0, 2);
    for (const x of [-3.2, 3.2])
      m.round(
        [
          [0.42, 2],
          [0.42, 6.6],
          [0, 6.6],
        ],
        x,
        -1,
      );
    for (const [i, x] of [-1.5, 0, 1.5].entries())
      m.moving(moves.light, { by: i / 3 }, () =>
        m.lamp(circle(x, 1, 0.4), 2.4, 0.15),
      );
  },
  network(m) {
    const [a, b, c]: Vec2[] = [
      [-3.5, 1.5],
      [3.5, 1.5],
      [0, 5.5],
    ];
    for (const [from, to] of [
      [a, b],
      [a, c],
      [b, c],
    ])
      m.plate(stroke([from, to], 0.6), -0.3, 0.3);
    for (const [i, at] of [a, b, c].entries())
      m.moving(moves.light, { by: i / 3 }, () => {
        const node = () => m.ball(...at, 0, 1.5);
        if (i === 2) m.light(node);
        else node();
      });
  },
  cluster(m) {
    // Seven hexagons, close together, around the one that is lit.
    const lying = (x: number, z: number) => hexagon(x, z, 1.4, 0.15);
    const pitch = 1.4 * Math.sqrt(3) + 0.35;
    for (let i = 0; i < 6; i++) {
      const at = (Math.PI * (2 * i + 1)) / 6;
      m.moving(moves.hop, { by: i / 6 }, () =>
        m.slab(lying(pitch * Math.cos(at), pitch * Math.sin(at)), 0, 3.2),
      );
    }
    m.light(() => m.slab(lying(0, 0), 0, 5));
  },
  cloud(m) {
    m.plate(
      heap([
        [-3, 3.3, 1.8],
        [-0.4, 4.2, 2.7],
        [2.9, 3.4, 1.9],
      ]),
      -1.4,
      1.4,
    );
    for (const [i, x] of [-1.8, 0, 1.8].entries())
      m.moving(moves.light, { by: i / 3 }, () =>
        m.light(() => m.plate(pill(x - 0.6, 0, x + 0.6, 0.9), -0.6, 0.6)),
      );
  },
  web(m) {
    // A globe, whose light shows between the lines of its map.
    const [y, r] = [3.5, 3.5];
    for (const [from, to] of [
      [-90, -3],
      [3, 90],
    ])
      m.round(arc(0, y, r, from, to), 0, 0, 8);
    m.moving(moves.light, {}, () => m.light(() => m.ball(0, y, 0, r - 0.2)));
  },
  plug(m) {
    m.moving(moves.light, {}, () => {
      for (const x of [-1.5, 1.5])
        m.lamp(panel(x - 0.55, 4, x + 0.55, 7, 0.4), -0.5, 1);
    });
    m.plate(
      soft([
        [-3.1, 4.7, 0.4],
        [3.1, 4.7, 0.4],
        [3.1, 1.5, 2.2],
        [0.6, 1.5],
        [0.6, 0],
        [-0.6, 0],
        [-0.6, 1.5],
        [-3.1, 1.5, 2.2],
      ]),
      -1.4,
      1.4,
    );
  },
  queue(m) {
    // Whoever is first is lit.
    for (let i = 0; i < 4; i++) {
      const x = -3.75 + 2.5 * i;
      m.moving(moves.advance, { at: [x, 0], by: cells(2.5) }, () => {
        const one = () =>
          m.plate(panel(x - 0.75, 0, x + 0.75, 5, 0.5), -2.2, 2.2);
        if (i === 3) m.light(one);
        else one();
      });
    }
  },
} satisfies Figures;
