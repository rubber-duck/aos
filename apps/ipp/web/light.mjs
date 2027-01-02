// The light of AOS, as the user set it on this screen: the look, its colors, the
// two dials and the beacon. How bright it should be depends on the room that the
// screen is in, so this browser keeps it and not the server.
//
// The camera tells it to everything in the World, see grid/neon.js. Panels,
// controls and text get it from the page, see grid/look.js.
import { cameraEffects } from "./cyber-glass.mjs";
import { remembered, remember } from "./remembered.mjs";

export const usualLight = Object.freeze({
  /** Dark wet glass with tubes and holograms, or the plain look. */
  neon: true,
  /** Only what works, waits for the user or failed keeps its light. */
  beacon: false,
  /** How bright everything is that has no light of its own. */
  room: 1,
  /** How much light is in the air: glow, halos and mirror images. */
  glow: 1,
});
/** How far each dial goes, in steps of `dialStep`. */
export const dials = Object.freeze({ room: [0.15, 1.3], glow: [0, 1] });
export const dialStep = 0.05;

/** A value of a dial that it can have. Anything else is the usual one. */
export function dialled(name, value) {
  const [low, high] = dials[name];
  if (!Number.isFinite(value)) return usualLight[name];
  const step = Math.round(Math.min(high, Math.max(low, value)) / dialStep);
  return Number((step * dialStep).toFixed(2));
}
/** The light in `value`, with the usual one for whatever it does not say. */
export const lightOf = ({ neon, beacon, room, glow } = {}) => ({
  neon: typeof neon === "boolean" ? neon : usualLight.neon,
  beacon: beacon === true,
  room: dialled("room", room),
  glow: dialled("glow", glow),
});

/** The light that this screen had last. The address can ask for a look. */
export function lightAt(query) {
  const light = lightOf(remembered());
  const fx = query.get("fx");
  return fx ? { ...light, neon: !["off", "day"].includes(fx) } : light;
}
export const keepLight = (light) => remember(lightOf(light));

/**
 * The camera has two numbers for its materials: its bloom and its reflections.
 * They carry all four values. The bloom goes in steps of 1/64. Below that are
 * the steps of the room, and then how far the beacon is on, from 0 to 1, which
 * can move. So nobody can see in the picture that they are there.
 *
 * `bloomOf` gives the bloom in units, where the beacon is the last one.
 */
export const bloomUnits = 2048;
export const beaconRoom = [0.05, 0.9];
const roomSteps = 32;
export function bloomOf({ bloom, neon, beacon, room = 1, glow = 1 }) {
  const quiet = room === 1 && !beacon;
  if (!bloom && quiet) return 0;
  const strength = bloom
    ? glow * (neon ? cameraEffects.night : cameraEffects.bloom)
    : 0;
  return (
    Math.round(strength * 64) * roomSteps +
    Math.round(room / dialStep) +
    beaconRoom[0] +
    (beacon ? beaconRoom[1] : 0)
  );
}
/** Any reflections at all mean the neon look, also without glow. */
export const leastMirror = 0.01;
export const mirrorOf = ({ neon, glow = 1 }) =>
  neon ? leastMirror + (1 - leastMirror) * glow : 0;
