// What light, height and time mean in AOS, as numbers. The rules behind them
// are in docs/architecture/visual-language.md. The World, the panels and the
// Shell all take them from here, so one thing looks the same everywhere.
import { palette, signals } from "./cyber-glass.mjs";

/**
 * Whose light it is. `text` is the tone for letters and thin lines on a panel,
 * `light` the one that shines through dark glass.
 */
export const roles = Object.freeze({
  /** The user: pointer, focus, choice, message and voice. */
  you: { text: palette.accent, light: palette.accent },
  /** An agent at work: its messages, steps, reading and voice. */
  agent: { text: palette.agent, light: signals.busy },
  /** It waits for the user. Nothing else has this color. */
  waits: { text: palette.waits, light: signals.attention },
  failed: { text: palette.error, light: signals.error },
  /** Finished well, and not looked at yet. */
  done: { text: palette.online, light: signals.done },
  /** The glass itself: rims, grids and links at rest. */
  glass: { text: palette.neutral, light: palette.line },
});

/**
 * How strong a light is. It is `fresh` when something has just happened and
 * cools to `steady` for as long as that is true and new. Once the user has seen
 * it, a `trace` is left. Whatever is over has no light.
 *
 * A thing that is there has light on its face and its rim. One that is still
 * open, expected or only under the pointer has it on its rim alone.
 */
export const strength = Object.freeze({ trace: 0.3, steady: 0.62, fresh: 1 });

/**
 * Whose turn it is, in cells from the place where a tile rests. Up is for the
 * user, down is handed over or broken.
 */
export const height = Object.freeze({
  /** A floor with the user's focus, and everything on it. */
  focus: 0.22,
  /** The tile under the pointer. */
  hand: 0.13,
  /** The first and the last tile of a path to something that waits. */
  path: [0.03, 0.15],
  /**
   * The raised tile at its end stands on two others, and one that is not the
   * newest on one. A tile is half as high as it is wide, see tile-glass.js.
   */
  flag: 1,
  flagSeen: 0.5,
  /** A floor whose agent is at work. */
  working: -0.17,
  /** What was pressed until the result is there, also a door by a message. */
  pressed: -0.26,
  broken: -0.4,
});

/** In seconds. */
export const seconds = Object.freeze({
  /** The answer to a hand. */
  touch: 0.12,
  /** One part changes its state. */
  turn: 0.24,
  /** A tile takes its place. */
  settle: 0.42,
  /** One wave over a floor. */
  pass: 2.2,
  /** One breath of the ground. Nothing that has no cause is faster. */
  swell: 8,
});
/** How fast light runs over the ground, in cells per second. */
export const travel = 15;
/** The longest that a light may take on its way, in seconds. */
export const longestWay = 1.5;

/** IPP's springs, by what they stand for. */
export const springs = Object.freeze({
  /** Under the hand. */
  touch: { frequency: 5, damping: 0.8 },
  press: { frequency: 6, damping: 1 },
  /** A part changes its state. What waits for the user gets warm like this. */
  turn: { frequency: 2.4, damping: 1 },
  /** It has failed. Nobody can see that this takes time at all. */
  strike: { frequency: 14, damping: 1 },
  /** Something takes a new place, and passes it a little. */
  rise: { frequency: 2.1, damping: 0.55 },
  /** A light calms down. */
  cool: { frequency: 0.9, damping: 1 },
  /** What is finished, and the light that follows it slowly. */
  steps: { frequency: 1.5, damping: 1 },
  cooled: { frequency: 0.16, damping: 1 },
  /** The ground forgets a light. Half of it is gone after a good minute. */
  forget: { frequency: 0.004, damping: 1 },
});

/**
 * How soon the light of a state is there. The more urgent it is, the sooner.
 */
export const appears = Object.freeze({
  error: springs.strike,
  attention: springs.turn,
  busy: springs.turn,
  done: springs.cool,
});
/**
 * When the light of what has just failed goes out, twice, in seconds after it
 * failed. From then on it stays still.
 */
export const blinks = Object.freeze([
  [0.2, 0.29],
  [0.42, 0.51],
]);

/**
 * The times of every meter, as on a mixing desk: its scale in dB, how many of
 * them it falls in a second, and for how many seconds the highest lamp stays on.
 * See meter.mjs.
 */
export const meterTimes = Object.freeze({ range: 36, fall: 20 / 1.5, hold: 2 });

/** Messages that wait for an agent lie in rows. More than `most` are a number. */
export const pile = Object.freeze({ most: 9, across: 3 });
