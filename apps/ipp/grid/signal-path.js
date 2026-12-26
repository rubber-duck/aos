// Where the light of a message runs and when. The renderer draws it from these
// numbers alone.
import { bounds, link } from "./links.js";
import { fall, flash, gather, pulseSeconds, tail } from "./signal.js";

const pace = 15,
  longest = 1.5;

function hash(text) {
  let h = 2166136261;
  for (const c of text) h = Math.imul(h ^ c.codePointAt(0), 16777619);
  return h >>> 0;
}
const room = 34;
const clear = (x, z, areas) =>
  Math.max(Math.abs(x), Math.abs(z)) <= room &&
  areas.every(
    (a) =>
      x < a.x - 1 ||
      x > a.x + a.width + 1 ||
      z < a.z - 1 ||
      z > a.z + a.depth + 1,
  );

/**
 * The spot of the actor `name` near `area`. It depends on the name alone, so
 * the same actor is always found in the same place, unless a floor is there.
 * With one window in front the ground shows only beside it. So the spots are
 * there and not far, as long as there is room.
 */
export function spotOf(area, name, areas) {
  const seed = hash(name);
  const edges = ["right", "left", "front", "back"];
  let first;
  for (let n = 0; n < 32; n++) {
    const h = hash(`${seed}/${n}`);
    const edge = edges[n < 16 ? h % 2 : h % 4];
    const alongZ = edge === "front" || edge === "back";
    const side = alongZ ? area.width : area.depth;
    // Corners are left out where the floor has more to offer.
    const inset = side > 2 ? 1 : 0;
    const offset = inset + ((h >>> 3) % (side - 2 * inset + 1));
    const ahead = edge === "front" || edge === "right" ? 1 : -1;
    const near = alongZ
      ? area.z + (ahead > 0 ? area.depth : 0)
      : area.x + (ahead > 0 ? area.width : 0);
    const from = (alongZ ? area.x : area.z) + offset;
    const far = near + ahead * (3 + ((h >>> 8) % 3));
    const to = from + (((h >>> 12) % 9) - 4);
    const way = {
      alongZ,
      from: near,
      to: far,
      turn: near + ahead,
      left: from,
      right: to,
      start: { edge, offset },
    };
    first ??= way;
    const [x, z] = alongZ ? [to, far] : [far, to];
    if (clear(x, z, areas)) return way;
  }
  return first;
}

const reversed = ({ from, to, left, right, start, end, ...way }) => ({
  ...way,
  from: to,
  to: from,
  left: right,
  right: left,
  start: end,
  end: start,
});

/**
 * The way from one Area to another, or to or from the spot of an actor that
 * has none. `from` and `to` are places along the main axis and `left` and
 * `right` across it. The light changes sides at `turn`.
 */
export function wayOf({ from, to, name }, areas) {
  if (!from) return reversed(spotOf(to, name, areas));
  if (!to) return spotOf(from, name, areas);
  const wire = link(bounds(from), bounds(to));
  const alongZ = wire.from.edge === "front" || wire.from.edge === "back";
  const [main, side] = alongZ ? [2, 0] : [0, 2];
  const [a, turn, , b] = wire.via;
  return {
    alongZ,
    from: a[main],
    to: b[main],
    turn: turn[main],
    left: a[side],
    right: b[side],
    start: { edge: wire.from.edge, offset: wire.from.offset },
    end: { edge: wire.to.edge, offset: wire.to.offset },
  };
}

/** When a light is where, in seconds, and how fast it runs, in cells. */
export function timesOf({ from, to, turn, left, right, start, end }) {
  const length =
    Math.abs(turn - from) + Math.abs(right - left) + Math.abs(to - turn);
  const speed = Math.max(pace, length / longest);
  const ground = start ? fall : gather;
  const there = ground + length / speed;
  const done = end ? there + fall + pulseSeconds : there + flash;
  return {
    speed,
    ground,
    there,
    seconds: Math.max(done, there + fall + tail / speed),
  };
}

/** The ground a light can touch, in whole cells. */
export function groundOf({ alongZ, from, to, turn, left, right, start, end }) {
  const reach = start && end ? 1 : 5;
  const span = (...values) => {
    const low = Math.min(...values) - reach;
    return [low, Math.max(...values) + reach - low];
  };
  const main = span(from, to, turn),
    side = span(left, right);
  const [[x, width], [z, depth]] = alongZ ? [side, main] : [main, side];
  return { shape: "plane", at: [x, 0, z], width, depth };
}

const most = 12,
  apart = 0.25,
  patience = 2.5;
/**
 * Decides which messages are shown, and when. It is a picture and not a log:
 * messages that follow each other closely on the same way are one light, and
 * with too much at once some are left out. An answer waits until the light of
 * its question has arrived, even if the actor was faster than that. Times are
 * in seconds.
 */
export function schedule() {
  // By way: when its last light started, and when that one arrives.
  const last = new Map();
  let running = [];
  return function plan({ from, to, there, reply }, now) {
    running = running.filter((end) => end > now);
    for (const [key, { arrives }] of last)
      if (arrives < now - patience) last.delete(key);
    const asked = (reply && last.get(`${to} ${from}`)?.arrives) || 0;
    const starts = Math.max(now, asked);
    const before = last.get(`${from} ${to}`);
    if (before && starts < before.starts + apart) return;
    if (starts > now + patience || running.length >= most) return;
    last.set(`${from} ${to}`, { starts, arrives: starts + there });
    running.push(starts + there);
    return starts - now;
  };
}
