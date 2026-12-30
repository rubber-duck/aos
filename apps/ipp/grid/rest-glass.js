// The material of glass that nothing happens to: solid blocks, clear cubes, the
// light where they stand, and the glow around a page.
//
// kind    see below
// appear  how much of it is there, from 0 to 1
import { basics, helpers, rgb } from "./shade.js";

export const restKinds = { block: 0, cube: 1, foot: 2, halo: 3 };

export const restGlass = {
  parameters: { dimensions: "vec3", tint: "vec3", kind: "f32", appear: "f32" },
  vertex: `${basics}
void materialVertex() {
  vec3 vertex=a_position;
  // Extend only the light falloff outside the bounds of the page, as far for a
  // mesh that is scaled.
  if(p_kind>2.5) vertex.xy+=.32*sign(vertex.xy)
    /vec2(length(u_model[0].xyz),length(u_model[1].xyz));
  gl_Position=u_mvp*vec4(vertex,1.);
  if(p_kind>1.5) gl_Position.z-=.00004*gl_Position.w;
  v_position=(u_model*vec4(a_position,1.)).xyz;
  v_color=a_color;
  // Orthographic depth gradient = the local direction into the scene.
  v_normal=normalize(vec3(u_mvp[0].z,u_mvp[1].z,u_mvp[2].z)
    /vec3(length(u_model[0].xyz),length(u_model[1].xyz),length(u_model[2].xyz)));
  v_uv=a_position.xz;
  v_weight=a_position.y;
}`,
  fragment: `${helpers}
vec4 materialFragment() {
  vec2 uv=v_color.xy, q=uv-.5, fp=pixelSpan(uv), gap=.5-abs(q);
  float face=floor(v_color.z*8.+.5);
  vec3 white=mix(p_tint,${rgb("text")},.57);
  if(p_kind>2.5) {
    // Only the glow around the page, which draws its own border.
    vec2 edge=abs(q)*(p_dimensions.xy+.64)-.5*p_dimensions.xy;
    float d=length(max(edge,0.))+min(0.,max(edge.x,edge.y));
    float halo=.064*spot(d,.032)+.013*spot(d,.095);
    return vec4(mix(p_tint,white,.28),p_appear*step(0.,d)*halo);
  }
  if(p_kind>1.5) {
    // It has a one-cell margin around what stands there.
    vec2 inset=abs(q*p_dimensions.xz)-(p_dimensions.xz*.5-1.);
    float outside=length(max(inset,vec2(0.)));
    float contact=.19*spot(outside,.14)+.46*spot(outside,.048);
    return vec4(p_tint,p_appear*contact*(1.-smoothstep(.72,1.,outside)));
  }
  vec2 dim=face>2.5?p_dimensions.xz:(face>1.5?p_dimensions.zy:p_dimensions.xy);
  vec3 ray=v_normal.y>0.?-v_normal:v_normal;
  vec2 along=face>2.5?vec2(ray.x,-ray.z):vec2(face>1.5?sign(ray.x)*ray.z:ray.x,ray.y);
  // At a shared crease the two faces each draw half a line.
  vec2 inset=step(vec2(0.),along*sign(q))*min(vec2(1.),.25/fp);
  vec2 pixels=gap/fp, stroke=clamp(1.09-abs(pixels-inset),0.,1.);
  float edge=max(stroke.x,stroke.y);
  float px=max(0.,min(pixels.x,pixels.y));
  float d=max(0.,min(gap.x*dim.x,gap.y*dim.y));
  float rim=exp(-px*.65)*.11+exp(-d*8.)*.068;
  float sheen=spot(uv.x+.33*uv.y-.18,.23)+.53*spot(uv.x-.44*uv.y-.71,.21);
  if(p_kind<.5) {
    // An opaque block has no alpha. It condenses out of a fine raster.
    if(hash(floor(gl_FragCoord.xy))>=p_appear) discard;
    vec3 c=${rgb("deck")}+(face>1.5?.7:1.)*${rgb("line")}*.18*(.54+sheen);
    if(face>2.5) c+=p_tint*.034*sheen;
    else c=c*(.53+.48*uv.y)+p_tint*.18*uv.y*uv.y;
    c+=mix(p_tint,${rgb("neutral")},.36)*(edge*.53+rim*.33);
    return vec4(c,1.);
  }
  float top=step(2.5,face), bevel=exp(-d*17.), pool=spot(uv.y,.17)*(1.-top);
  vec3 c=p_tint*(.046+.086*sheen+.17*top+.52*pool+.72*rim);
  c+=white*(.09*bevel+.05*pool*sheen+.69*edge);
  ippSetEmission(p_appear*white*.35*edge);
  return vec4(c,p_appear*min(1.,.58+.13*top+edge*.67+rim*.45));
}`,
};
