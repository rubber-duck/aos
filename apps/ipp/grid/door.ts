// The front row of a floor is where it deals with others. Its middle tile is
// the door: a message that comes in presses it down for as long as it is open,
// and one that was refused breaks it. The tiles beside it carry the marks of
// the floor's own questions, and hold still under them.
//
// doors      front, right, back and left: 1 is down and 2 is broken. Messages
//            use the other edges only if the ground in front is not free
// heldTiles  the columns with a mark, as two numbers of 16 bits

import { height } from "../web/language.mjs";
import { glsl } from "./shade.ts";

/** The tile of an edge of `size` cells where messages come in. */
export const doorOf = (size: number) => Math.floor((size - 1) / 2);

export const doorTile = `
void doorTile(inout Tile t, vec2 cell, vec2 size) {
  if(cell.y==size.y-1. && columnIn(p_heldTiles,cell.x)) {
    t.lift=0.;
    t.calm=1.;
  }
  vec2 middle=floor((size-1.)*.5);
  vec2 on=step(abs(cell-middle),vec2(.25)), far=step(size-1.,cell), near=step(cell,vec2(0.));
  float door=max(on.x*max(far.y*p_doors.x,near.y*p_doors.z),on.y*max(far.x*p_doors.y,near.x*p_doors.w));
  if(door<=.001) return;
  t.lift=mix(t.lift,${glsl(height.pressed)},min(1.,door));
  t.calm=max(t.calm,min(1.,door));
  if(door>1.) breakTile(t,door-1.,steadyLight*(door-1.));
}
`;
