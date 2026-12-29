// How the tiles of a floor stand, move and shine. One function works it out
// for a tile from the parameters of the floor's material, so only IPP's clocks
// and springs have to run. Every file named below adds one thing to it.
import { tileSize } from "../web/ground.mjs";
import { arrivalClock, arrivalTile } from "./arrival.js";
import { doorTile } from "./door.js";
import { handTile } from "./hand.js";
import { glsl, shine } from "./shade.js";
import { voiceTile } from "./voice.js";
import { waitTile } from "./waiting.js";
import { workTile } from "./work.js";

/** How far a floor rises while it is held, in cells. */
export const lift = 0.24;
/** How far the breath of the ground takes the tiles of a floor along. */
const breath = 0.1;

export const tileParameters = {
  // How far the last tile is behind the first along X and Z, and how much the
  // floor is held, from 0 to 1.
  carry: "vec3",
  // See arrival.js.
  appear: "f32",
  arrivalRoom: "vec4",
  arrivalTimes: "vec4",
  arrivalLight: "vec3",
  broken: "f32",
  // See work.js.
  work: "vec4",
  states: "vec4",
  ended: "vec2",
  // See waiting.js.
  waitWay: "vec4",
  waitFlag: "vec4",
  waitHand: "vec3",
  // See door.js and hand.js.
  doors: "vec4",
  heldTiles: "vec2",
  hand: "vec4",
  // See voice.js.
  voiceAges1: "vec4",
  voiceAges2: "vec4",
  voiceLevels1: "vec4",
  voiceLevels2: "vec4",
  voicePlace: "vec4",
  voiceTurn: "vec4",
};

/**
 * Tiles are solid. They never enter each other or the ground, which is `under`
 * cells below the floor. That holds for every state, so nothing has to look
 * for collisions while it moves. Only a post, whose top alone goes up, gets
 * higher than what stands on the floor expects. It is in front of everything.
 */
export const tileMotion = `${shine}
struct Tile {
  float lift;   // from its place, in cells
  float post;   // how much higher only its top is
  float size;   // of its cell
  vec2 lean;    // its rise per cell along X and Z
  vec2 behind;  // from its place along X and Z
  float level;  // how high it stands in the breath of the ground, 0 to 1
  float calm;   // how much something else holds it still
  float join;   // how much it is a part of one plate
  float empty;  // a place in the row that no step has filled
  Shine shine;  // the light it holds
  bool hidden;
};
${arrivalClock}
${workTile}
${waitTile}
${doorTile}
${handTile}
${voiceTile}
${arrivalTile}
// A floor that is picked up rises and its tiles loosen, from the middle to the
// edge. When it moves, the front leads and the rest follows.
void carryTile(inout Tile t, vec2 middle, vec2 size) {
  float held=p_carry.z;
  float away=length(middle/max(size,vec2(1.)))*1.414;
  float loose=held>0.?max(0.,min(held,1.6*held-.6*away)):0.;
  float seed=tileSeed(middle+40.), other=tileSeed(1.7*middle.yx+53.);
  t.lift+=(held>0.?loose:held)*${glsl(lift)}-.08*loose*(1.-t.level);
  t.size=mix(t.size,.86,loose);
  t.lean+=(vec2(seed,other)-.5)*.14*loose;
  t.join*=1.-loose;
  float light=.42*loose;
  float gap=length(p_carry.xy);
  if(gap>.0005) {
    vec2 way=p_carry.xy/gap;
    float reach=max(.5,.5*dot(abs(way),size)-.5);
    float back=clamp(.5+.5*dot(middle,way)/reach,0.,1.);
    // The floor stretches along its way, which only takes tiles apart. Each
    // is early or late by less than half of the gap to the next one.
    float room=.49*(1.-t.size)*min(1.,2.*gap);
    t.behind=p_carry.xy*back+way*room*(2.*seed-1.);
    // The rear hangs, and every tile leans into the way it goes.
    t.lift-=.5*gap*back*back;
    t.lean-=way*min(.24,.3*gap);
    light=min(1.,light+1.3*gap*back);
  }
  // It is in the user's hand.
  shine(t.shine,youLight,light,0.);
}
// On the ground a tile first lies flat, and then its lowest corner stops.
void landTile(inout Tile t, float under) {
  float edge=.5*t.size;
  float dip=edge*(abs(t.lean.x)+abs(t.lean.y));
  t.lean*=clamp((under+max(0.,t.lift))/max(dip,.0001),0.,1.);
  t.lift=max(t.lift,edge*(abs(t.lean.x)+abs(t.lean.y))-under);
}
// "middle" is that of the tile, from the middle of a floor of "size". "place"
// is the same on the ground, and "under" how far that is below.
Tile tileState(vec2 middle, vec2 size, vec2 place, float under) {
  vec2 cell=floor(middle+.5*size);
  Tile t;
  t.lift=0.;
  t.post=0.;
  t.size=${glsl(tileSize)};
  t.lean=vec2(0.);
  t.behind=vec2(0.);
  t.calm=0.;
  t.join=0.;
  t.empty=0.;
  t.shine=Shine(vec3(0.),vec3(0.));
  t.hidden=false;
  workTile(t,cell,size);
  doorTile(t,cell,size);
  handTile(t,middle);
  waitTile(t,cell,size);
  voiceTile(t,middle,size);
  // At rest it breathes with the ground. Whatever says something holds still,
  // so that only its own motion shows.
  float rest=.5+.4*groundSwell(place);
  t.level=mix(1.,rest,awake()*(1.-groundLost())*(1.-min(1.,t.calm)));
  t.lift-=${glsl(breath)}*(1.-t.level);
  carryTile(t,middle,size);
  landTile(t,under);
  arrivalTile(t,middle,size,under);
  return t;
}`;
