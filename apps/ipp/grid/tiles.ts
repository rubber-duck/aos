// How the tiles of a floor stand, move and shine. One function works it out
// for a tile from the parameters of the floor's material, so only IPP's clocks
// and springs have to run. Every file named below adds one thing to it.
import { tileSize } from "../web/ground.mjs";
import { arrivalClock, arrivalTile } from "./arrival.ts";
import { cubeParameters, cubeTile } from "./cube-ground.ts";
import { doorTile } from "./door.ts";
import { handTile } from "./hand.ts";
import { glsl, shine } from "./shade.ts";
import { waitTile } from "./waiting.ts";
import { workTile } from "./work.ts";
import type { Parameters } from "./types.ts";

/** How far a floor rises while it is held, in cells. */
export const lift = 0.24;
/** How much of its cell a tile covers while its floor is held. */
export const looseSize = 0.86;

export const tileParameters = {
  // How far the last tile is behind the first along X and Z, and how much the
  // floor is held, from 0 to 1.
  carry: "vec3",
  // See arrival.ts.
  appear: "f32",
  arrivalRoom: "vec4",
  arrivalTimes: "vec4",
  arrivalLight: "vec3",
  broken: "f32",
  // See work.ts.
  work: "vec4",
  states: "vec4",
  ended: "vec2",
  // See waiting.ts.
  waitWay: "vec4",
  waitFlag: "vec4",
  waitHand: "vec3",
  // See door.ts and hand.ts.
  doors: "vec4",
  heldTiles: "vec2",
  hand: "vec4",
  // See cube-ground.ts.
  ...cubeParameters,
} satisfies Parameters;

/**
 * Tiles always lie level and square to the grid, whatever happens to them. They
 * only go up and down, and a floor that moves takes them along its way.
 *
 * Tiles are solid. They never enter each other or the ground, which is `under`
 * cells below the floor. That holds for every state, so nothing has to look
 * for collisions while it moves. Only a post, whose top alone goes up, gets
 * higher than what stands on the floor expects. It is in front of everything.
 */
export const tileMotion = `${shine}
struct Tile {
  float lift;   // from its place, in cells
  float post;   // how much higher only its top is, on a stack of other tiles
  float climb;  // how much its light climbs that stack
  float size;   // of its cell
  vec2 behind;  // from its place along X and Z
  float level;  // where it is in the breath of the ground, 0 to 1
  float calm;   // how much something else holds it still
  float join;   // how much it is a part of one plate
  float empty;  // a place in the row that no step has filled
  float through; // how much a line crosses out what was there
  Shine shine;  // the light it holds
  bool hidden;
};
${arrivalClock}
${workTile}
${waitTile}
${doorTile}
${handTile}
${cubeTile}
${arrivalTile}
// A floor that is picked up rises and its tiles loosen, from the middle to the
// edge. When it moves, the front leads and the rest follows.
void carryTile(inout Tile t, vec2 middle, vec2 size) {
  float held=p_carry.z;
  float away=length(middle/max(size,vec2(1.)))*1.414;
  float loose=held>0.?max(0.,min(held,1.6*held-.6*away)):0.;
  float seed=tileSeed(middle+40.);
  t.lift+=(held>0.?loose:held)*${glsl(lift)}-.08*loose*(1.-t.level);
  t.size=mix(t.size,${glsl(looseSize)},loose);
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
    // The rear hangs.
    t.lift-=.5*gap*back*back;
    light=min(1.,light+1.3*gap*back);
  }
  // It is in the user's hand.
  shine(t.shine,youLight,light,0.);
}
// "middle" is that of the tile, from the middle of a floor of "size". "place"
// is the same on the ground, and "under" how far that is below.
Tile tileState(vec2 middle, vec2 size, vec2 place, float under) {
  vec2 cell=floor(middle+.5*size);
  Tile t;
  t.lift=0.;
  t.post=0.;
  t.climb=0.;
  t.size=${glsl(tileSize)};
  t.behind=vec2(0.);
  t.calm=0.;
  t.join=0.;
  t.empty=0.;
  t.through=0.;
  t.shine=Shine(vec3(0.),vec3(0.));
  t.hidden=false;
  workTile(t,cell,size);
  doorTile(t,cell,size);
  handTile(t,middle);
  waitTile(t,cell,size);
  cubeTile(t,middle);
  // At rest it breathes with the ground, only in its light: what stands on it
  // meets its gaps. Whatever says something holds still, so that only its own
  // motion shows.
  float rest=.5+.4*groundSwell(place);
  t.level=mix(1.,rest,awake()*(1.-groundLost())*(1.-min(1.,t.calm)));
  carryTile(t,middle,size);
  // The ground stops it.
  t.lift=max(t.lift,-under);
  arrivalTile(t,middle,size,under);
  return t;
}`;
