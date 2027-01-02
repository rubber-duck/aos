// The material of an agent's eyes and hand in the World: what it has read, and
// the way to what it points at. Each part is one flat piece beside the thing it
// belongs to and draws itself from the clock of its own event. So nothing has
// to run per frame, and the parts of an event cannot get out of step.
//
// kind    0 the small tile beside a thing, 1 a piece of the way to one, along
//         its longer side, 2 a veil over a panel that does nothing for now
// clock   from 0 to 1, and how many seconds that stands for
// timing  when the light reaches the piece, in seconds, and how fast it crosses
//         it, in cells per second
// stay    how much of it stays, and one more touch
// piece   for the way whether it runs backwards, and upwards. For a tile whether
//         only its rim shows, because something was held back
import { seconds } from "../web/language.mjs";
import { basics, glsl, helpers } from "./shade.ts";
import type { Material } from "./types.ts";

export const lookKinds = { tile: 0, way: 1, veil: 2 };
/**
 * How far in front of a part its origin is, in cells. IPP draws what lets light
 * through from the back to the front and goes by the origin, so without this a
 * wide panel can cover what lies on it.
 */
export const inFront = 4;

export const lookGlass = {
  parameters: {
    dimensions: "vec3",
    tint: "vec3",
    kind: "f32",
    clock: "vec2",
    timing: "vec2",
    stay: "vec2",
    piece: "vec2",
  },
  vertex: `${basics}
void materialVertex() {
  vec3 p=a_position;
  p.z-=${glsl(inFront)}/length(u_model[2].xyz);
  gl_Position=u_mvp*vec4(p,1.);
  gl_Position.z-=.00012*gl_Position.w;
  v_position=(u_model*vec4(p,1.)).xyz;
  v_color=a_color;
  v_normal=vec3(0.,1.,0.);
  v_uv=a_color.xy;
  v_weight=0.;
}`,
  fragment: `${helpers}
float now() { return p_clock.x*p_clock.y-p_timing.x; }
vec2 sizeOf() { return p_dimensions.y>.0001?p_dimensions.xy:p_dimensions.xz; }
vec4 lit(vec3 c, float alpha, float hot) {
  if(neon()>0. && p_kind<1.5) return neonOver(neonLit(c,(1.5+5.*hot)*clamp(alpha,0.,1.)));
  ippSetEmission(c*hot);
  return vec4(c,clamp(alpha,0.,1.));
}
vec4 tile(vec2 uv) {
  vec2 size=sizeOf(), p=abs(uv-.5)*size;
  float since=now();
  if(since<=0.) return vec4(0.);
  vec2 half_=.5*size*vec2(1.,smoothstep(0.,.14,since));
  float pixel=max(fwidth(uv.x)*size.x,fwidth(uv.y)*size.y);
  float d=max(p.x-half_.x,p.y-half_.y);
  float solid=clamp(.5-d/pixel,0.,1.), inner=clamp(.5-(d+1.25*pixel)/pixel,0.,1.);
  float hot=min(1.,exp(-since*3.2)+p_stay.y);
  float body=mix(solid,solid-inner,p_piece.x);
  float level=mix(steadyLight,freshLight,hot);
  return lit(p_tint,body*level*p_stay.x,.9*hot*(1.-.7*p_piece.x));
}
// It is the light of a message, but its line stays.
vec4 way(vec2 uv) {
  bool up=p_piece.y>.5;
  vec2 size=up?sizeOf().yx:sizeOf();
  vec2 p=(up?uv.yx:uv)*size;
  if(p_piece.x>.5) p.x=size.x-p.x;
  float behind=(now()-p.x/p_timing.y)*p_timing.y;
  if(behind<=0.) return vec4(0.);
  float head=max(0.,1.-.8*behind)*smoothstep(0.,.15,behind);
  float light=(steadyLight*smoothstep(0.,.4,behind)+head)*p_stay.x;
  float pixel=up?fwidth(uv.x)*size.y:fwidth(uv.y)*size.y;
  vec2 line=lineLight(abs(p.y-.5*size.y),.022,pixel);
  return lit(p_tint,(line.x+line.y)*light,.8*head+.35*light);
}
vec4 veil() {
  return lit(p_tint,.6*smoothstep(0.,${glsl(seconds.settle)},now())*p_stay.x,0.);
}
vec4 materialFragment() {
  return p_kind<.5?tile(v_color.xy):p_kind<1.5?way(v_color.xy):veil();
}`,
} satisfies Material;
