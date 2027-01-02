// The material of the ground, and of what a floor does to it.
//
// kind    0 the ground itself, 1 the ground around a floor, 2 what a raised
//         floor stands on
// reach   how far a floor lights the ground, and how far it is above it
// raise   how much higher the floor stands than its place
import { ground, tileSize } from "../web/ground.mjs";
import { arrivalClock, arrivalGround, arrivalParameters } from "./arrival.ts";
import { apart } from "./focus.ts";
import { basics, glsl, helpers, lightOf, rgb, shine } from "./shade.ts";
import { neonTube } from "./neon.ts";
import { spillLight, spillParameters } from "./spill.ts";
import { lift, looseSize } from "./tiles.ts";
import type { Material } from "./types.ts";

export const groundKinds = { ground: 0, around: 1, legs: 2 };
/** How far a floor lights the ground around it, in cells. */
export const floorReach = 6;

// How far the face of a tile of the floor is from the border of its cell.
const legGap = `
float legGap() { return .5-.5*mix(${glsl(tileSize)},${glsl(looseSize)},clamp(p_carry.z,0.,1.)); }`;
export const groundGlass = {
  parameters: {
    dimensions: "vec3",
    tint: "vec3",
    kind: "f32",
    idle: "f32",
    lost: "f32",
    reach: "vec2",
    raise: "f32",
    carry: "vec3",
    arrivalLight: "vec3",
    ...arrivalParameters,
    ...spillParameters,
  },
  vertex: `${basics}
${shine}
${legGap}
flat out vec3 eye;
out vec2 plan;
void materialVertex() {
  vec3 vertex=a_position;
  // What a floor stands on reaches up to it, right below the faces of its tiles.
  if(p_kind>1.5) {
    if(a_color.y>.5) vertex.y+=p_raise+${glsl(lift)}*p_carry.z;
    vertex.xz+=legGap()*sign(.5*p_dimensions.xz-a_position.xz);
  }
  eye=eyeOnGround();
  plan=vertex.xz;
  gl_Position=u_mvp*vec4(vertex,1.);
  // Light on the ground needs a little more separation at grazing angles.
  if(p_kind>.5) gl_Position.z-=.00004*gl_Position.w;
  v_position=(u_model*vec4(vertex,1.)).xyz;
  v_color=a_color;
  v_normal=lookOnGround();
  v_uv=a_position.xz;
  v_weight=a_position.y;
}`,
  fragment: `${helpers}
${ground(rgb)}
${arrivalClock}
${arrivalGround}
${legGap}
${spillLight}
${neonTube}
flat in vec3 eye;
in vec2 plan;
vec4 over(vec3 c) {
  float alpha=clamp(max(c.r,max(c.g,c.b)),0.,1.);
  return vec4(c/max(alpha,.0001),alpha);
}
// The light that a floor sheds on whole tiles, and its shadow. "p" is from its
// middle.
vec4 around(vec2 g, vec2 p, vec2 size) {
  GroundHit hit=groundHit(g,v_normal);
  vec2 middle=g-p;
  float gap=p_reach.y+p_raise;
  vec2 a=max(vec2(0.),abs(hit.near.cell+.5-middle)-.5*size);
  vec2 b=max(vec2(0.),abs(hit.far.cell+.5-middle)-.5*size);
  vec2 away=vec2(length(a),length(b));
  vec2 glow=exp(-away*away/(p_reach.x*p_reach.x*.16))*(1.-smoothstep(.6*p_reach.x,p_reach.x-.5,away));
  // Below the floor only its edge lets light in.
  vec2 inside=abs(p)-.5*size;
  float under=clamp(-max(inside.x,inside.y),0.,1.5)/1.5;
  float there=arrivalThere(p,size);
  glow*=(1.-.9*under)*there*mix(vec2(.2),vec2(1.),vec2(hit.near.alive,hit.far.alive));
  if(neon()>0.) {
    // Only what is lit up there sheds light on the tiles. They mirror it, too.
    float ends=1.-smoothstep(.5*p_reach.x,p_reach.x-.2,length(max(vec2(0.),abs(p)-.5*size)));
    vec3 c=neonFalls(hit.near.shape,hit.near.cell+.5-middle,p,p_spill,p_spillAt,p_spillHigh+p_raise);
    c+=neonFalls(hit.near.shape,hit.near.cell+.5-middle,p,${lightOf("you")}*p_mine.x,vec4(0.,0.,.5*size+${glsl(apart)}),p_mine.y+p_raise);
    float own=hash(hit.near.cell+.5);
    c+=neonHue(${lightOf("you")})*p_mine.x*3.2*hit.near.shape.x*neonWet(v_normal)*neonTube(p,v_normal,.5*size+${glsl(apart)},p_mine.z+p_raise,mix(.45,1.1,own*own));
    c*=there*ends*airLight();
    float dim=there*(gap>.01?.75*under:0.), a=max(dim,.02*clamp(max(c.r,max(c.g,c.b)),0.,1.));
    return vec4(c/max(a,.0001),a);
  }
  vec3 light=mix(${rgb("line")},p_tint,.3)*roomLight();
  vec4 lit=over(groundLit(hit,glow.x,glow.y,light*.3,.12,.14,.6));
  float outside=length(max(inside,vec2(0.)));
  float shade=there*(gap>.01?mix(.62*spot(outside,.3+.45*gap),.86,under):.55*spot(outside,.16));
  float alpha=lit.a+shade*(1.-lit.a);
  return vec4((lit.rgb*lit.a+${rgb("veil")}*.2*shade*(1.-lit.a))/max(alpha,.0001),alpha);
}
// The edges of a raised floor's tiles run on down to the corners of the tiles of
// the ground below them. Each grows down from its tile once that is in its place.
vec4 legs(float up) {
  // The mesh starts at a corner of the floor and not in its middle.
  vec2 pixel=max(vec2(.0001),fwidth(plan));
  bool front=pixel.x>pixel.y;
  float along=front?plan.x:plan.y, px=front?pixel.x:pixel.y;
  // The same stroke as that of the tile, see tile-glass.ts.
  float inside=(abs(along-floor(along+.5))-legGap())/px;
  float light=clamp(1.09-abs(inside-.5),0.,1.)*(.45+.55*up*up);
  if(!arrived()) {
    vec2 size=p_dimensions.xz;
    vec2 cell=clamp(floor(plan),vec2(0.),size-1.)+.5-.5*size;
    float foot=1.-1.3*clamp((arrivalAge(cell)-.8*arrivalRise)/(.2*arrivalRise+arrivalSettle),0.,1.);
    light*=smoothstep(foot,foot+.3,up);
  }
  light*=roomLight();
  if(neon()>0.) return vec4(.17*neonAir,.5*light);
  return vec4(mix(${rgb("line")},p_tint,.3),.42*light*mix(1.,.4,groundLost()));
}
// The ground at night. It is wet, and has no light of its own.
vec3 wetGround(vec2 g) {
  vec2 pixel=pixelSpan(g), cell=floor(g);
  vec3 shape=tileShape(g-cell-.5,pixel,tileNear(pixel));
  float lamp=groundLamp(g), own=hash(cell+.5);
  vec3 c=.0095*neonAir*(.35+.65*shape.x);
  c+=.05*neonAir*shape.y*(.25+.75*lamp);
  // Far away the air is never quite dark.
  c+=.016*neonAir*(1.-lamp);
  // It mirrors a sky that is never dark over a city, and breathes with it. One
  // side of it is a little bluer, and the other one greener.
  float wave=.5+.5*groundSwell(cell)*awake(), side=smoothstep(-.9,.9,.055*(cell.x-groundEye.x)+.035*(cell.y-groundEye.y)+.25*(wave-.5));
  c+=.026*neonAir*mix(vec3(.6,.75,1.5),vec3(.8,1.1,.65),side)*shape.x*(.3+.7*own)*(.3+.7*wave)*(.35+.5*lamp);
  ippSetReflection(vec3(0.,1.,0.),mix(.22,.52,own*own),neonWet(v_normal)*(.3+.7*shape.x));
  return c;
}
vec4 materialFragment() {
  groundEye=eye;
  vec2 g=v_position.xz;
  if(p_kind<.5 && neon()>0.) return vec4(wetGround(g)*roomLight(),1.);
  if(p_kind<.5) return vec4(ground(g,v_normal,0.)*roomLight(),1.);
  if(p_kind>1.5) return legs(v_color.y);
  vec2 size=p_dimensions.xz-2.*p_reach.x;
  vec4 c=around(g,plan,size);
  if(arrived()) return c;
  // Every cell shows on the ground before its tile rises.
  vec2 off=abs(plan)-.5*size;
  float glow=arrivalOutline(plan,size,${glsl(tileSize / 2)},pixelSpan(plan))*step(max(off.x,off.y),0.);
  vec3 light=p_arrivalLight*glow;
  if(neon()>0.) light=neonHue(light)*3.;
  ippSetEmission(light*.5);
  return vec4(mix(c.rgb,light,clamp(glow,0.,1.)),max(c.a,min(1.,glow)));
}`,
} satisfies Material;
