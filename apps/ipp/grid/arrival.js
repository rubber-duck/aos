// How an application arrives in the World. Its floor builds up first. Then
// its panels fade in. Both run on IPP's clock, so a busy actor cannot stall
// them.

// The floor builds up from its middle to both ends. A cell lights up on the
// ground `lead` seconds before its tile starts, the tile takes `rise` to get
// into place, and `settle` is left for the last edges to cool down. The wave
// slows down with distance, so a large floor does not take much longer.
// Across its shorter side it runs faster, by `slant`.
const lead = 0.2,
  settle = 0.2,
  pace = 0.23,
  slant = 0.55;
/** How long a tile takes to get into its place, in seconds. */
export const rise = 0.42;
/** How long the floor of an `area` takes to build up, in seconds. */
export function buildSeconds({ width, depth }) {
  const [long, short] = [Math.max(width, depth), Math.min(width, depth)];
  const reach = (long - 1 + slant * (short - 1)) / 2;
  return lead + pace * Math.sqrt(reach) + rise + settle;
}
/**
 * The same times for the glass shader. `size` is the floor in cells and `p` a
 * point on it, from its middle. The age is in seconds: negative while the
 * cell only glows, then its tile rises.
 */
export const buildClock = `const float buildLead=${lead.toFixed(4)};
const float buildRise=${rise.toFixed(4)};
const float buildSettle=${settle.toFixed(4)};
bool built() { return p_appear>.9999; }
// When the wave reaches a point.
float buildWave(vec2 p, vec2 size) {
  vec2 slant=size.x<size.y?vec2(${slant.toFixed(4)},1.):vec2(1.,${slant.toFixed(4)});
  float reach=dot(size-1.,slant)*.5;
  return ${pace.toFixed(4)}*sqrt(reach)*dot(abs(p),slant)/max(reach,.001);
}
float buildAge(vec2 p, vec2 size) {
  float wave=buildWave(.5*(size-1.),size);
  float clock=p_appear*(buildLead+wave+buildRise+buildSettle);
  return clock-buildLead-buildWave(p,size);
}
// The middle of the cell under a point.
vec2 buildCell(vec2 p, vec2 size) {
  vec2 cell=clamp(floor(p+.5*size),vec2(0.),size-1.);
  return cell+.5-.5*size;
}`;
/** How long a panel takes to fade in, in seconds. */
export const fadeSeconds = 0.45;

/**
 * When the floor under an application's World is finished, in milliseconds
 * as Date.now() counts them. openArea in @ipp/area fills this in.
 */
export const floors = new WeakMap();

/** Seconds until the floor under `world` is finished. 0 when it is, or if there is none. */
export function untilBuilt(world) {
  const left = ((floors.get(world) ?? 0) - Date.now()) / 1000;
  return Math.min(3, Math.max(0, left));
}

/**
 * How long a clip lasts that needs `seconds`: at most a thousandth longer, and
 * a number that stays the same in 32 bits. IPP keeps the time a clip is
 * measured from in 32 bits. Rounded up past the end, it would refuse the clip.
 */
export const clipSeconds = (seconds) => Math.ceil(seconds * 1024) / 1024;
