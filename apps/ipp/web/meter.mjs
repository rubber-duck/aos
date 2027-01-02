// How every meter of AOS moves, like the peak meter of a mixing desk: the lamps
// are on at once, go out from the top at a steady pace, and the highest one stays
// on for a while. So a short sound or a value that has fallen can still be read.
import { meterTimes } from "./language.mjs";

const { range, fall, hold } = meterTimes;
/** How much of its scale a meter falls in a second. */
export const meterPace = fall / range;
/** How far above its place the highest lamp starts, so that it stays for a while. */
const ahead = hold * meterPace;

const fallen = (from, { at, to }, now) =>
  Math.max(to, from - ((now - at) / 1000) * meterPace);
/**
 * A meter that stands at `to`. `level` is where its lamps end, and `peak` where
 * the highest one is, which is never above `top`. Both fall to `to` since `at`.
 */
export const meterAt = (to) => ({
  ...{ to, at: 0, level: to, peak: to, top: to },
  /** How often it has changed. */
  hits: 0,
});
/**
 * The `meter` from `now` on, in ms. It falls to `to`, and before that it is at
 * least as high as `hit`.
 */
export function meterTo(meter, { to, hit = to }, now) {
  const level = Math.max(hit, fallen(meter.level, meter, now));
  const peak = fallen(meter.peak, meter, now);
  const higher = level >= Math.min(peak, meter.top);
  return {
    ...{ to, at: now, level, hits: meter.hits + 1 },
    ...(higher
      ? { peak: level + ahead, top: level }
      : { peak, top: meter.top }),
  };
}
/** Whether the `meter` is lower than a sound of this height. */
export const meterHears = (meter, hit, now) =>
  hit > fallen(meter.level, meter, now);

/** How high a sound is on the scale, from the mean of its squares. */
const loudest = -12;
export const loudnessOf = (power) =>
  Math.max(
    0,
    Math.min(
      1,
      1 + (10 * Math.log10(Math.max(1e-12, power)) - loudest) / range,
    ),
  );
