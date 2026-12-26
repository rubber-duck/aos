/** Strokes from -1 to 1, each a flat list of points. */
type Strokes = number[][];

function oval(rx: number, ry: number, y = 0, start = 0, end = 2 * Math.PI) {
  const points: number[] = [];
  for (let i = 0; i <= 24; i++) {
    const angle = start + ((end - start) * i) / 24;
    points.push(rx * Math.cos(angle), y + ry * Math.sin(angle));
  }
  return points;
}
function box(x: number, y: number, r: number, t: number) {
  return [x, y, r, y, r, t, x, t, x, y];
}

const symbols: [name: string, words: RegExp, strokes: () => Strokes][] = [
  [
    "web",
    /\b(edge|web|www|internet|browser|client)\b/i,
    () => [oval(1, 1), oval(0.45, 1), [-1, 0, 1, 0]],
  ],
  [
    "code",
    /\b(api|code|function|service)\b/i,
    () => [
      [-0.45, 1, -1, 1, -1, -1, -0.45, -1],
      [0.45, 1, 1, 1, 1, -1, 0.45, -1],
      [-0.22, 0.33, -0.55, 0, -0.22, -0.33],
      [0.22, 0.33, 0.55, 0, 0.22, -0.33],
    ],
  ],
  [
    "stack",
    /\b(cache|stack|layer|queue)\b/i,
    () => [
      [-1, 0.35, 0, 0.96, 1, 0.35, 0, -0.25, -1, 0.35],
      ...[-0.04, -0.43].map((y) => [-1, y, 0, y - 0.6, 1, y]),
    ],
  ],
  [
    "router",
    /\b(router|gateway|switch|proxy)\b/i,
    () => [
      box(-1, -0.9, 1, -0.21),
      [-0.7, -0.21, -1, 1],
      [0.7, -0.21, 1, 1],
      oval(0.5, 0.53, 0.1, 0.76, 2.38),
      oval(0.26, 0.26, 0.1, 0.76, 2.38),
      [-0.72, -0.54, -0.54, -0.54],
    ],
  ],
  [
    "gauge",
    /\b(telemetry|metrics|monitor|logs)\b/i,
    () => [oval(1, 1), oval(0.65, 0.65), oval(0.18, 0.18), [0, 0, 0.93, 0.87]],
  ],
  [
    "chip",
    /\b(inference|compute|agent|worker|model|cpu|gpu|ai)\b/i,
    () => [
      box(-0.72, -0.72, 0.72, 0.72),
      ...[-0.45, 0, 0.45].flatMap((i) =>
        [-1, 1].flatMap((side) => [
          [side * 0.72, i, side, i],
          [i, side * 0.72, i, side],
        ]),
      ),
      [-0.43, -0.34, -0.16, 0.33, 0.1, -0.34],
      [-0.35, -0.1, 0.02, -0.1],
      [0.35, -0.34, 0.35, 0.33],
    ],
  ],
];
const other = () =>
  [-0.47, 0.47].flatMap((y) => [
    box(-0.83, y - 0.33, 0.83, y + 0.33),
    [-0.6, y, -0.4, y],
  ]);

/** The line symbol for a large block, chosen by the words in its name. */
export function symbolFor(label: string) {
  const found = symbols.find(([, words]) => words.test(label));
  return found
    ? { name: found[0], strokes: found[2]() }
    : { name: "other", strokes: other() };
}
