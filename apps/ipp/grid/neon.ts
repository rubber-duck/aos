// How everything looks at night: dark wet glass, and light from tubes and
// holograms. The camera decides it. It adds reflections to the picture only
// then, and tells every material, so a floor, a graph and the World of an
// application always change together. Without them nothing here has any effect.
//
// The camera's two numbers also carry the dials of the user and the beacon, in
// both looks, see web/light.mjs.

import { colorsOf } from "../web/cyber-glass.mjs";
import { blinks } from "../web/language.mjs";
import {
  beaconRoom,
  bloomUnits,
  dialStep,
  leastMirror,
} from "../web/light.mjs";
import { colorIn, linearColor, vec3 } from "./linear.ts";

// All that is nobody's has one color, that of the glass in this look. In the
// air, on the ground and in unlit glass there is a little white in it, and it is
// as bright as any other color would be there.
const { cold } = colorsOf(true).palette;
const air = linearColor(cold).map((n, _, all) => n / Math.max(...all) + 0.08);
const bright = 0.2126 * air[0] + 0.7152 * air[1] + 0.0722 * air[2];

const f = (n: number) => n.toFixed(5);
/** For both shaders. */
export const neon = `
uniform highp vec2 u_ipp_effects;  // the camera's bloom and reflections
float neon() { return step(.001,u_ipp_effects.y); }
// How much light is in the air.
float airLight() { return clamp((u_ipp_effects.y-${f(leastMirror)})/${f(1 - leastMirror)},0.,1.); }
// How far the beacon is on. Then only what works, waits for the user or failed
// keeps its light, and the user's own.
float beacon() {
  float n=fract(u_ipp_effects.x*${f(bloomUnits)});
  return step(.00001,u_ipp_effects.x)*clamp((n-${f(beaconRoom[0])})/${f(beaconRoom[1])},0.,1.);
}
// For light that is none of these.
float calmLight() { return 1.-.86*beacon(); }
// How bright is what has no light of its own.
float roomLight() {
  float n=mod(floor(u_ipp_effects.x*${f(bloomUnits)}),32.)*${f(dialStep)};
  return mix(1.,n,step(.00001,u_ipp_effects.x))*(1.-.84*beacon());
}
// The light of a tube of this color: purer than its glass. White is cool, and
// not as strong, because it has all the others in it.
vec3 neonHue(vec3 c) {
  float high=max(c.r,max(c.g,c.b)), low=min(c.r,min(c.g,c.b));
  if(high<.0001) return vec3(0.);
  vec3 pure=c/high;
  return high*mix(vec3(.40,.46,.54),pow(pure,vec3(1.35)),smoothstep(.2,.45,1.-low/high));
}
// The gas of what is nobody's: models without a state, links and panels at rest.
const vec3 neonCold=${colorIn(cold)};
const vec3 neonAir=${vec3(air.map((n) => (0.25 * n) / bright))};
// Glass without light.
vec3 neonDark(vec3 c) { return dot(c,vec3(.25,.5,.25))*(.16+1.3*neonAir); }
// What has just failed is lit at once, goes out twice and then stays still. "age"
// is in seconds.
float failedBlink(float age) {
  float out_=step(${f(blinks[0][0])},age)*step(age,${f(blinks[0][1])})+step(${f(blinks[1][0])},age)*step(age,${f(blinks[1][1])});
  return 1.-.88*out_;
}
// What is drawn as light over something else: its color, and how strong it is.
vec3 neonLit(vec3 c, float strong) {
  float high=max(c.r,max(c.g,c.b));
  return neonHue(c)*strong*high;
}
// Light alone. It adds up, so what is behind it still shows.
vec4 neonOver(vec3 c) {
  float alpha=.02*clamp(max(c.r,max(c.g,c.b)),.005,1.);
  return vec4(c/alpha,alpha);
}
`;
/** For fragment shaders, after the helpers. */
export const neonParts = `
// The lamps of a screen, "n" on a cell. From far away they are one light.
float neonLamps(vec2 p, float n) {
  vec2 q=p*n, px=pixelSpan(q), a=.5-.5*cos(6.2831853*q);
  return mix(4.*a.x*a.y,1.,smoothstep(.16,.42,max(px.x,px.y)));
}
// How much wet glass mirrors. It is more, the flatter one looks at it.
float neonWet(vec3 ray) { return .24+.76*pow(1.-clamp(-ray.y,0.,1.),2.5); }
// Where the lamps of what is being drawn are, and how many a cell has.
vec2 neonAt=vec2(0.);
float neonFine=0.;
`;
/**
 * For the ground: the mirror image of a tube that runs around a box, "h" above
 * it. A tube is thinner than what the camera finds in its picture. "p" is from
 * the middle of the box, and "inner" is half the size of what the tube is around.
 */
export const neonTube = `
// One straight piece. Wet glass draws its light out along "u", the way the
// viewer looks.
vec2 neonPiece(vec2 q, vec2 a, vec2 b, vec2 u, vec2 blur) {
  vec2 way=b-a, off=q-a-way*clamp(dot(q-a,way)/dot(way,way),0.,1.);
  vec2 d=vec2(dot(off,u),dot(off,vec2(-u.y,u.x)))/blur;
  float r=dot(d,d);
  return vec2(exp(-r),exp(-.16*r));
}
float neonTube(vec2 p, vec3 ray, vec2 size, float h, float rough) {
  vec2 way=ray.xz/max(.05,-ray.y), q=p+way*h, u=normalize(way);
  float wide=.04+.13*rough*h;
  vec2 blur=wide*vec2(2.8,1.), light=vec2(0.);
  for(int i=0;i<4;++i) {
    vec2 out_=i==0?vec2(1.,0.):i==1?vec2(-1.,0.):i==2?vec2(0.,1.):vec2(0.,-1.);
    vec2 along=abs(out_.yx)*size, at=out_*size;
    // What it is around hides the tube behind it.
    float seen=1.-smoothstep(.45,.85,dot(out_,u));
    light=max(light,seen*neonPiece(q,at-along,at+along,u,blur));
  }
  return min(1.,.05/wide)*light.x+.12*light.y;
}
`;
