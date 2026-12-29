// The material of floors: solid tiles of dark glass, one per cell. The vertex
// shader places each tile and gives it its light, see tiles.js. So all that is
// left for the fragments is glass, and light in one shape.

import { ground, groundBreath } from "../web/ground.mjs";
import { arrivalClock } from "./arrival.js";
import { basics, helpers, lightOf, rgb, shining } from "./shade.js";
import { tileMotion, tileParameters } from "./tiles.js";

const varyings = (way) => `
flat ${way} vec3 tileRim;
flat ${way} vec3 tileFace;
flat ${way} vec4 tileLook;  // how high it stands, plate, empty, and 1 while it arrives
flat ${way} vec3 eye;
flat ${way} float faceOf;
${way} vec2 plan;           // the place on the floor, from its middle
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
  vertex.y+=t.lift+dot(corner,t.lean)+p_raise;
  if(a_position.y>0.) vertex.y+=t.post;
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
  vec2 q=uv-.5, fp=pixelSpan(uv), gap=.5-abs(q);
  vec3 ray=v_normal;
  // At a shared crease the two faces each draw half a line. On the outer
  // silhouette keep the bright core one pixel inside the mesh, so fractional
  // coverage of the last sample cannot switch a bright line on or off.
  // Top UVs run along +X/-Z. Side U runs back-to-front on the left,
  // front-to-back on the right, and along +X on the forward face.
  vec2 along=top?vec2(ray.x,-ray.z):vec2(across?sign(ray.x)*ray.z:ray.x,ray.y);
  vec2 inset=step(vec2(0.),along*sign(q))*min(vec2(1.),.25/fp);
  vec2 pixels=gap/fp;
  vec2 stroke=clamp(1.09-abs(pixels-inset),0.,1.);
  float edge=max(stroke.x,stroke.y);
  float px=max(0.,min(pixels.x,pixels.y));
  float d=max(0.,min(gap.x*dim.x,gap.y*dim.y));
  float rim=exp(-px*.65)*.11+exp(-d*8.)*.068;
  float sheen=spot(uv.x+.33*uv.y-.18,.23)+.53*spot(uv.x-.44*uv.y-.71,.21);
  // The rim of every tile, around its bevel. Front and back faces vary along
  // X, left and right faces along Z. Ignore the constant axis. A plate has no
  // seams.
  vec2 lines=tileLines(plan+.5*p_dimensions.xz);
  float seam=top?max(lines.x,lines.y):(across?lines.y:lines.x);
  seam*=1.-tileLook.y;
  // The glass itself: dim, and a little brighter the higher a tile stands.
  float level=tileLook.x*tileLook.x;
  vec3 tint=mix(${rgb("line")},p_tint,.4), white=mix(tint,${rgb("text")},.2);
  vec3 c=${rgb("deck")};
  c+=(${rgb("neutral")}*.05+tint*(.05+.08*level))*seam*(1.-edge);
  if(top) {
    c+=${rgb("line")}*(.024+.072*sheen);
    c+=tint*(.005+.02*sheen)*exp(-d*.7);
    c+=white*.014*sheen+tint*.05*exp(-d*6.);
  } else {
    // One continuous cut face, with a brighter upper lip.
    c*=.42+.78*smoothstep(.15,.83,uv.y);
    c+=tint*.02*uv.y+white*(.018*uv.y*uv.y+.014*sheen);
  }
  c+=tint*(.12*edge+rim*.34+.06*level*(edge+rim))+white*.089*edge;
  // Ease the cut face into shadow beneath the bevel.
  if(!top) c*=.14+.86*smoothstep(-.25,.84,uv.y/fp.y);
  c*=1.-.62*tileLook.z;
  // The light that this tile holds.
  vec2 foot=max(vec2(0.),1.35-.5*min(uv.y,1.-uv.y)/fp.yy);
  float outline=clamp(max(1.4*seam,top?edge:max(edge,foot.x)),0.,1.);
  vec3 glow;
  c+=shining(tileRim,tileFace,outline,top,uv.y,glow);
  // Work that is finished has become one plate. It keeps a thin edge.
  vec3 plate=${lightOf("done")}*tileLook.y*steadyLight*(.75*edge+.1*rim);
  c+=plate;
  ippSetEmission(glow+plate*.4);
  float lamp=groundLamp(v_position.xz);
  c*=mix(.4,1.,lamp)*mix(1.,.55,groundLost());
  return vec4(c,1.);
}`,
};
