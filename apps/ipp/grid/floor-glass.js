// The material of floors: solid tiles of dark glass, one per cell. The vertex
// shader places each tile and gives it its light, see tiles.js. So all that is
// left for the fragments is glass, and light in one shape.

import { ground, groundBreath, idleSeconds } from "../web/ground.mjs";
import { arrivalClock } from "./arrival.js";
import { basics, glsl, helpers, lightOf, rgb, shining } from "./shade.js";
import { tileGap, tileGlass, tileHeight } from "./tile-glass.js";
import { tileMotion, tileParameters } from "./tiles.js";

const varyings = (way) => `
flat ${way} vec3 tileRim;
flat ${way} vec3 tileFace;
flat ${way} vec4 tileLook;  // how high it stands, plate, empty, and 1 while it arrives
flat ${way} vec3 eye;
flat ${way} float faceOf;
${way} vec2 plan;           // the place on the floor, from its middle
${way} float down;          // how far below the top of its tile, in layers
flat ${way} vec2 stack;      // how many layers it has, and how much a light climbs them
`;
export const floorGlass = {
  parameters: {
    dimensions: "vec3",
    tint: "vec3",
    idle: "f32",
    lost: "f32",
    // How much higher the whole floor stands, in cells.
    raise: "f32",
    ...tileParameters,
  },
  vertex: `${basics}
${groundBreath}
${varyings("out")}
${tileMotion}
void materialVertex() {
  vec3 vertex=a_position;
  vec3 at=tileCorner(a_color.z,p_dimensions.xz);
  vec2 middle=at.xy;
  faceOf=at.z;
  eye=eyeOnGround();
  float under=(u_model*vec4(0.,-.5*p_dimensions.y,0.,1.)).y;
  Tile t=tileState(middle,p_dimensions.xz,(u_model*vec4(middle.x,0.,middle.y,1.)).xz-.5,max(0.,under));
  vec2 corner=vertex.xz-middle;
  vertex.y+=t.lift+p_raise;
  // Only the top of a post goes up. What it leaves behind is a stack of tiles.
  if(a_position.y>0.) vertex.y+=t.post;
  stack=vec2((p_dimensions.y+t.post)/${glsl(tileHeight)},t.climb*awake()*(1.-groundLost()));
  down=a_position.y>0.?0.:stack.x;
  vertex.xz=middle+corner*t.size+t.behind;
  gl_Position=t.hidden?vec4(2.,2.,2.,1.):u_mvp*vec4(vertex,1.);
  tileRim=t.shine.rim;
  tileFace=t.shine.face;
  float away=arrivalAge(middle);
  tileLook=vec4(t.level,t.join,t.empty,away<1000.?1.:0.);
  plan=a_position.xz;
  v_position=(u_model*vec4(a_position,1.)).xyz;
  v_color=a_color;
  v_normal=lookOnGround();
  v_uv=a_position.xz;
  v_weight=a_position.y;
}`,
  fragment: `${helpers}
${ground(rgb)}
${shining}
${tileGlass}
${arrivalClock}
${varyings("in")}
// While a floor grows, the light on its edge moves along with it. Gives the
// place on the face and the size of the face.
void growingFace(inout vec2 uv, inout vec2 dim) {
  vec2 room=p_arrivalRoom.zw-p_arrivalRoom.xy;
  if(arrived() || tileLook.w>.5 || room.x*room.y<.01) return;
  float now=smoothstep(0.,1.,arrivalNow());
  vec2 low=mix(p_arrivalRoom.xy,-.5*p_dimensions.xz,now);
  vec2 high=mix(p_arrivalRoom.zw,.5*p_dimensions.xz,now);
  vec2 at=(plan-low)/(high-low);
  if(faceOf>2.5) {
    uv=vec2(at.x,1.-at.y);
    dim=high-low;
    return;
  }
  bool side=faceOf>1.5;
  float along=side?at.y:at.x;
  float before=(side?plan.y/p_dimensions.z:plan.x/p_dimensions.x)+.5;
  uv.x=abs(uv.x-before)<.002?along:1.-along;
  dim.x=side?high.y-low.y:high.x-low.x;
}
vec4 materialFragment() {
  groundEye=eye;
  bool top=faceOf>2.5, across=faceOf>1.5;
  vec2 uv=v_color.xy;
  vec2 dim=top?p_dimensions.xz:(across?p_dimensions.zy:p_dimensions.xy);
  growingFace(uv,dim);
  vec2 fp=pixelSpan(uv);
  float dark=0.;
  if(!top) {
    float nth=clamp(floor(down),0.,max(0.,ceil(stack.x-.02)-1.));
    uv.y=1.-(down-nth);
    fp.y=pixelSpan(vec2(down)).y;
    dim.y=${glsl(tileHeight)};
    if(stack.x>1.02) {
      // The lowest one has no light until all of it is out of the ground.
      dark=1.-smoothstep(.5,1.,stack.x-nth);
      // Between it and the next one it is dark, like between the steps of a graph.
      if(nth<stack.x-1.02) {
        const float gap=${glsl(tileGap / tileHeight)};
        dark=max(dark,clamp((gap-uv.y)/fp.y+.5,0.,1.));
        uv.y=clamp((uv.y-gap)/(1.-gap),0.,1.);
        fp.y/=1.-gap;
      }
    }
  }
  // A plate has no seams.
  TileGlass t=tileGlass(top,across,uv,fp,dim,plan+.5*p_dimensions.xz,v_normal,
    mix(${rgb("line")},p_tint,.4),tileLook.x,tileLook.y,tileLook.z);
  vec3 c=t.color;
  // The light that this tile holds.
  vec3 glow;
  // Tile by tile it climbs what waits for the user, and rests on top of it.
  float after=fract(p_idle*${glsl(Math.round(idleSeconds / 3.2))})*3.2-.13*floor(stack.x-down);
  float climbs=1.+.9*stack.y*smoothstep(0.,.08,after)*exp(-2.6*max(0.,after));
  c+=shining(tileRim*climbs,tileFace*climbs,t.outline,top,uv.y,glow);
  // Work that is finished has become one plate. It keeps a thin edge.
  vec3 plate=${lightOf("done")}*tileLook.y*steadyLight*(.75*t.edge+.1*t.rim);
  c+=plate;
  c=mix(c,${rgb("deck")}*.2,dark);
  ippSetEmission((glow+plate*.4)*(1.-dark));
  return vec4(c*tileLamp(v_position.xz),1.);
}`,
};
