// Light that something lit sheds on the ground at night, where the tiles catch it
// like edge-lit glass. It is worked out from one box. What they mirror, the camera
// adds. In the plain look nothing sheds light.
//
// spill      the color of the light, times its strength
// spillAt    the box that shines, from the middle of the floor: its middle along
//            X and Z and half of its size
// spillHigh  how high above the ground that box starts
import { ground } from "../web/ground.mjs";
import { basics, helpers, lightOf, rgb, shine } from "./shade.ts";
import type { Material, Parameters } from "./types.ts";

export const spillParameters = {
  spill: "vec3",
  spillAt: "vec4",
  spillHigh: "f32",
  mine: "vec3",
} satisfies Parameters;
export const spillLight = `
// How much light a place gets that is "away" from a box "high" above it.
float spillFalls(float away, float high) {
  float near=.5+high;
  return near*near/(near*near+away*away);
}
vec3 neonFalls(vec3 shape, vec2 middle, vec2 p, vec3 light, vec4 at, float high) {
  vec2 tile=max(vec2(0.),abs(middle-at.xy)-at.zw), here=max(vec2(0.),abs(p-at.xy)-at.zw);
  float lit=mix(spillFalls(length(tile),high),spillFalls(length(here),high),.5);
  return neonHue(light)*lit*(.05*shape.x+.55*shape.y+.12*shape.z);
}
`;
/** The same light around a node, on the step that it stands on. All in tiles. */
export const spillGlass = {
  parameters: {
    // The size of the block, the rest of its step around its middle, and where
    // the lattice is from there.
    block: "vec3",
    within: "vec4",
    lattice: "vec2",
    lights: "vec4",
    states: "vec4",
    idle: "f32",
    lost: "f32",
  },
  vertex: `${basics}
${shine}
void materialVertex() {
  vec2 q=mix(p_within.xy,p_within.zw,a_position.xz);
  vec4 p=vec4(q.x,.004,q.y,1.);
  gl_Position=u_mvp*p;
  gl_Position.z-=.00002*gl_Position.w;
  v_position=(u_model*p).xyz;
  v_color=a_color;
  v_normal=lookOnGround();
  v_uv=q;
  v_weight=0.;
}`,
  fragment: `${helpers}
${ground(rgb)}
${spillLight}
vec4 materialFragment() {
  vec3 light=${lightOf("you")}*(p_lights.x+.6*p_lights.y)+${lightOf("agent")}*.6*p_states.x
    +${lightOf("failed")}*1.3*p_states.y+${lightOf("done")}*p_states.z*calmLight()+${lightOf("waits")}*1.6*p_states.w;
  if(neon()<=0. || light.r+light.g+light.b<.002) discard;
  vec2 g=v_uv+p_lattice, cell=floor(g), pixel=pixelSpan(g);
  vec3 shape=tileShape(g-cell-.5,pixel,tileNear(pixel));
  vec2 away=max(vec2(0.),abs(v_uv)-.5*p_block.xz);
  float ends=1.-smoothstep(1.8,3.8,length(away));
  vec4 at=vec4(0.,0.,.5*p_block.xz);
  vec3 c=ends*airLight()*neonFalls(shape,cell+.5-p_lattice,v_uv,light,at,0.);
  float alpha=max(.0001,.02*clamp(max(c.r,max(c.g,c.b)),0.,1.));
  return vec4(c/alpha,alpha);
}`,
} satisfies Material;
