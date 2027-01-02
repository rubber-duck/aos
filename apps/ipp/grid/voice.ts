// The voices of a conversation, as the light of lamps and tiles. Eight pulses
// carry them. A pulse starts with a syllable and runs away from whoever speaks.
// IPP's clock moves it on, so a level is only needed when a voice gets louder,
// and no level means that nothing moves.
//
// voiceAges1/2    run from 0 to 1 in `pulseSeconds`, one per pulse
// voiceLevels1/2  how loud each one is: above 0 it is the user, below 0 the
//                 agent
// voicePlace      where the user's voice starts and the agent's ends, as X and Z
//                 from the middle of the mesh
import { glsl } from "./shade.ts";
import type { Parameters } from "./types.ts";

/** How many pulses there are. */
export const pulses = 8;
/** How long the clip of one pulse takes, in seconds. After that it is over. */
export const pulseSeconds = 2.4;
/** How fast a voice crosses the ground, in cells per second. */
export const groundSpeed = 13;
/** How long a syllable takes to its full height, in seconds. */
const attack = 0.085;

export const voiceParameters = {
  voiceAges1: "vec4",
  voiceAges2: "vec4",
  voiceLevels1: "vec4",
  voiceLevels2: "vec4",
  voicePlace: "vec2",
} satisfies Parameters;

/** How loud both are, for every material that shows it. */
export const voicePulse = `
// How loud the user (x) and the agent (y) are "after" seconds away from the
// source. A syllable rises fast and falls slowly.
vec2 voiceAt(vec2 after) {
  const float span=${glsl(pulseSeconds)}, attack=${glsl(attack)};
  vec4 a=max(vec4(0.),(p_voiceAges1*span-after.x)/attack);
  vec4 b=max(vec4(0.),(p_voiceAges2*span-after.x)/attack);
  vec4 c=max(vec4(0.),(p_voiceAges1*span-after.y)/attack);
  vec4 d=max(vec4(0.),(p_voiceAges2*span-after.y)/attack);
  float you=dot(max(vec4(0.),p_voiceLevels1),a*a*exp(2.-2.*a))
    +dot(max(vec4(0.),p_voiceLevels2),b*b*exp(2.-2.*b));
  float its=dot(max(vec4(0.),-p_voiceLevels1),c*c*exp(2.-2.*c))
    +dot(max(vec4(0.),-p_voiceLevels2),d*d*exp(2.-2.*d));
  // The end of a tail is too little to see and would leave tiles standing.
  vec2 loud=max(vec2(0.),vec2(you,its)-.03);
  return loud/(1.+.22*loud);
}`;
