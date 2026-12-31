// The ways of the arrows between panels that stand in columns. They run in the
// gaps between the columns and between the panels, so no arrow crosses code.
// Everything is in cells of the group, with Y down.

export type Panel = {
  id: string;
  column: number;
  x: number;
  y: number;
  width: number;
  height: number;
};
/**
 * From the height `y` of one panel to the height `end` of another. Without that
 * it ends where the other one has its name.
 */
export type Way = {
  id: string;
  from: string;
  y: number;
  to: string;
  end?: number;
};
export type Path = [number, number][];

/** Where an arrow ends: at the line with the name of its target. */
const name = [0.1, 0.27] as const;
/** A step that is smaller than this looks like a mistake. */
const step = 0.2;
/** One that is too small for two bends is spread over the whole way. */
const slight = 0.11;
/** What a head and a bend need in front of a panel, and beside one. */
const before = 0.32,
  beside = 0.12;
/** How far a way stays away from the panels that it passes. */
const apart = 0.2;

type Lane = { key: string; order: [number, number]; ways: number };

/**
 * `left` says where a column begins. All ways to one place share a lane, so many
 * uses of the same thing come together before they get there.
 */
export function route(
  panels: readonly Panel[],
  ways: readonly Way[],
  left: (column: number) => number,
): Map<string, Path> {
  const byId = new Map(panels.map((panel) => [panel.id, panel]));
  const right = (column: number) =>
    Math.max(
      left(column),
      ...panels.filter((p) => p.column === column).map((p) => p.x + p.width),
    );
  const known = ways.flatMap((way) => {
    const from = byId.get(way.from),
      to = byId.get(way.to);
    return from && to && from !== to ? [{ ...way, from, to }] : [];
  });
  // One that is alone goes straight if it can.
  const ends = new Map<string, number>();
  for (const { to, y, end: given } of known) {
    if (given !== undefined || ends.has(to.id)) continue;
    const end = Math.max(to.y + name[0], Math.min(to.y + name[1], y));
    ends.set(to.id, y > end && y - end < step ? y : end);
  }

  // The gap before each column has lanes. Gap n is on the left of column n.
  const gaps = new Map<number, Map<string, Lane>>();
  const take = (gap: number, key: string, order: [number, number]) => {
    const lanes = gaps.get(gap) ?? new Map<string, Lane>();
    gaps.set(gap, lanes);
    const lane = lanes.get(key) ?? { key, order, ways: 0 };
    lane.ways++;
    lanes.set(key, lane);
  };
  const plans = known.map(({ id, from, to, y, end: given }) => {
    const end = given ?? (ends.get(to.id) as number);
    const key = `${to.id} ${end}`;
    const forward = to.column > from.column;
    const same = to.column === from.column;
    // It leaves on the side that its target is on. Within a column that is the
    // right side, where the numbers of the lines are not.
    const first = forward || same ? from.column + 1 : from.column;
    const last = forward ? to.column : to.column + 1;
    const start = forward || same ? from.x + from.width : from.x;
    const stop = forward ? to.x : to.x + to.width;
    // Lanes in an order in which ways cross as little as possible.
    const down = end > y;
    const order: [number, number] = same
      ? [0, Math.abs(end - y)]
      : [1, down === forward ? -end : end];
    const slants = !same && first === last && Math.abs(end - y) < slight;
    if (!slants) take(first, key, order);
    if (last !== first) take(last, key, order);
    return { id, key, y, end, first, last, start, stop, slants };
  });
  const laneAt = (gap: number, key: string): number => {
    const lanes = [...(gaps.get(gap) as Map<string, Lane>).values()].sort(
      (a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1],
    );
    const end = left(gap);
    const from = Math.min(right(gap - 1), end - 1) + beside;
    const index = lanes.findIndex((lane) => lane.key === key);
    return from + ((end - before - from) * (index + 1)) / (lanes.length + 1);
  };
  /** A height at which nothing stands in the columns between two gaps. */
  const pass = (first: number, last: number, y: number, end: number) => {
    const [a, b] = first < last ? [first, last] : [last, first];
    const between = panels.filter((p) => p.column >= a && p.column < b);
    const free = (at: number) =>
      between.every(
        (p) => at <= p.y - apart + 0.01 || at >= p.y + p.height + apart - 0.01,
      );
    const far = (at: number) => Math.abs(at - y) + Math.abs(at - end);
    return [
      ...[y, end],
      ...between.flatMap((p) => [p.y - apart, p.y + p.height + apart]),
    ]
      .filter(free)
      .sort((p, q) => far(p) - far(q))[0];
  };
  return new Map(
    plans.map(({ id, key, y, end, first, last, start, stop, slants }) => {
      const path: Path = [[start, y]];
      if (!slants) {
        const x = laneAt(first, key);
        if (first === last) path.push([x, y], [x, end]);
        else {
          const at = pass(first, last, y, end) ?? end;
          const next = laneAt(last, key);
          path.push([x, y], [x, at], [next, at], [next, end]);
        }
      }
      path.push([stop, end]);
      return [id, tidy(path)];
    }),
  );
}

/** Without points that say nothing, and without steps too small for a bend. */
function tidy(path: Path): Path {
  const close = (a: number, b: number) => Math.abs(a - b) < 0.02;
  const kept: Path = [];
  for (const [x, y] of path) {
    const last = kept.at(-1);
    if (last && close(last[0], x) && close(last[1], y)) continue;
    const early = kept.at(-2);
    if (
      last &&
      early &&
      ((close(early[0], last[0]) && close(last[0], x)) ||
        (close(early[1], last[1]) && close(last[1], y)))
    )
      kept.pop();
    kept.push([x, last && close(last[1], y) ? last[1] : y]);
  }
  return kept;
}
