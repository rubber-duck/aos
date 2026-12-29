// What the floor shows while something on it waits for the user. A path of
// tiles leads from the element that waits to the front edge of the floor, and
// the last tile stands raised like a flag. All of it is light and height of
// tiles that are there anyway. The Stage gets no new object.
//
// The tiles compare themselves with a few numbers, so there is no loop, no
// texture and no mesh for it. Clips and springs of IPP drive the numbers:
//
// waitWay   the column of the path and the row at the foot of the element, how
//           many tiles the light has come, and how strong the path is lit
// waitFlag  how high the flag of this path stands in cells, then the columns
//           of all other flags as two numbers of 16 bits, and their height
// waitHand  how many tiles the answer of the user has come, what it is (1 for
//           a "no", and 2 more if it came from the Shell and starts at the
//           flag), and how many tiles the agent has come back
//
// A floor lights one path at a time: the newest, the one that is asked for, or
// the one that is being answered. It can have a flag in every column.
import { height } from "../web/language.mjs";
import { glsl } from "./shade.js";

/** Columns as two numbers of 16 bits each, for `waitFlag` and `heldTiles`. */
export const columnBits = (columns) =>
  [0, 16].map((from) =>
    [...new Set(columns)]
      .filter((n) => n >= from && n < from + 16)
      .reduce((sum, n) => sum + 2 ** (n - from), 0),
  );
/** Seconds between two tiles of a path. */
export const waitPace = 0.07;

/** The light on a path, for the tiles of a floor and the steps of a graph. */
export const waitPath = `
// The light of the tile that is "s" tiles from the foot of the element, on a
// path whose flag is tile "last": waiting, the user and the agent, each from 0
// to 1. The fourth is the flash of the front that has just come by.
vec4 waitLight(float s, float last) {
  float came=p_waitWay.z-s;
  float waits=smoothstep(0.,1.,came);
  float front=came>0.?exp(-1.1*came)*smoothstep(0.,.35,came):0.;
  // The answer puts out one tile after the other.
  float hand=p_waitHand.x-(p_waitHand.y>1.5?last-s:s);
  waits*=1.-smoothstep(0.,.5,hand);
  float you=hand>0.?exp(-.5*hand)*smoothstep(0.,.4,hand):0.;
  // The agent comes from the flag.
  float back=p_waitHand.z-(last-s);
  float agent=back>0.?exp(-.34*back*back)*smoothstep(0.,.5,back):0.;
  return vec4(waits,you,agent,front);
}
// It shows as a part of the "s" that a tile holds. A "yes" fills the tiles and
// a "no" only draws their rims.
void waitShine(inout Shine s, vec4 light) {
  shine(s,waitsLight,max(light.x*p_waitWay.w,light.w*p_waitWay.w),1.);
  shine(s,youLight,freshLight*light.y,1.-mod(p_waitHand.y,2.));
  shine(s,agentLight,freshLight*light.z,1.);
}`;
const steps = height.path.map(glsl);
export const waitTile = `
bool columnIn(vec2 bits, float column) {
  float half_=column<16.?bits.x:bits.y;
  return mod(floor(half_/exp2(mod(column,16.))),2.)>.5;
}
${waitPath}
// A tile on a stack of them. It holds its light like a lamp for as long as it
// stands, and the light climbs the stack, see floor-glass.js.
void waitFlag(inout Tile t, float up, float strength) {
  float stands=clamp(3.*up,0.,1.);
  t.lift=mix(t.lift,max(0.,t.lift),stands);
  t.post=max(t.post,up);
  t.climb=max(t.climb,stands);
  t.calm=max(t.calm,stands);
  shine(t.shine,waitsLight,strength*stands,2.4);
}
void waitTile(inout Tile t, vec2 cell, vec2 size) {
  if(p_waitWay.z+p_waitFlag.y+p_waitFlag.z+abs(p_waitFlag.x)<=0.) return;
  float last=size.y-1.-p_waitWay.y, s=cell.y-p_waitWay.y;
  bool front=cell.y==size.y-1.;
  if(cell.x!=p_waitWay.x || s<0.) {
    if(front && columnIn(p_waitFlag.yz,cell.x)) waitFlag(t,p_waitFlag.w,traceLight);
    return;
  }
  vec4 light=waitLight(s,last);
  // One that is over without an answer lets go of its tiles.
  light.x*=smoothstep(0.,.1,p_waitWay.w);
  // The path stands in its place and climbs a little to the flag.
  float held=max(light.x,max(light.y,light.z));
  float stair=mix(${steps[0]},${steps[1]},s/max(1.,last));
  t.lift=mix(t.lift,stair*light.x+.1*light.w*p_waitWay.w+.12*light.z,held);
  t.calm=max(t.calm,held);
  if(front && p_waitFlag.x>=0.) waitFlag(t,p_waitFlag.x,light.x*max(.8*steadyLight,p_waitWay.w));
  if(front && p_waitFlag.x<0.) {
    // The user pressed it down. It stays there until the agent has it.
    t.lift=mix(t.lift,p_waitFlag.x,min(1.,-6.*p_waitFlag.x));
    t.calm=1.;
    shine(t.shine,youLight,steadyLight*clamp(-5.*p_waitFlag.x,0.,1.)*(1.-light.z),0.);
  }
  // The flag has this light already.
  if(front) light.xw*=1.-clamp(3.*p_waitFlag.x,0.,1.);
  waitShine(t.shine,light);
}
`;
