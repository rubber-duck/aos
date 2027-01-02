// The material of glass that nothing happens to: solid blocks, clear cubes, the
// light where they stand, and the glow around a page.
//
// kind    see below
// appear  how much of it is there, from 0 to 1
// signal  1 if the beacon leaves it on, and the number that a `count` shows
import { basics, glsl, helpers, rgb } from "./shade.ts";
import type { Material } from "./types.ts";

export const restKinds = { block: 0, cube: 1, foot: 2, halo: 3, count: 4 };
/** The dots of 0 to 9, three in a row and five rows, from the top. */
const digits = [
  ...["111101101101111", "010110010010111", "111001111100111"],
  ...["111001111001111", "101101111001001", "111100111001111"],
  ...["111100111101111", "111001001001001", "111101111101111"],
  "111101111001111",
].map((dots) => Number.parseInt(dots, 2));
/**
 * A clear cube that is high enough is a bar of lamps on each other, like those of
 * a chart on a page. So high is one of them, in cells.
 */
const lampHigh = 0.25;

export const restGlass = {
  parameters: {
    dimensions: "vec3",
    tint: "vec3",
    kind: "f32",
    appear: "f32",
    signal: "vec2",
  },
  vertex: `${basics}
void materialVertex() {
  vec3 vertex=a_position;
  // Extend only the light falloff outside the bounds of the page, as far for a
  // mesh that is scaled.
  if(p_kind>2.5&&p_kind<3.5) vertex.xy+=.32*sign(vertex.xy)
    /vec2(length(u_model[0].xyz),length(u_model[1].xyz));
  gl_Position=u_mvp*vec4(vertex,1.);
  if(p_kind>1.5&&p_kind<3.5) gl_Position.z-=.00004*gl_Position.w;
  v_position=(u_model*vec4(a_position,1.)).xyz;
  v_color=a_color;
  // Orthographic depth gradient = the local direction into the scene.
  v_normal=normalize(vec3(u_mvp[0].z,u_mvp[1].z,u_mvp[2].z)
    /vec3(length(u_model[0].xyz),length(u_model[1].xyz),length(u_model[2].xyz)));
  v_uv=a_position.xz;
  v_weight=a_position.y;
}`,
  fragment: `${helpers}
const float digits[10]=float[10](${digits.map(glsl)});
vec4 materialFragment() {
  vec2 uv=v_color.xy, q=uv-.5, fp=pixelSpan(uv), gap=.5-abs(q);
  float face=floor(v_color.z*8.+.5);
  vec3 white=mix(p_tint,${rgb("text")},.57);
  if(p_kind>2.5&&p_kind<3.5) {
    // Only the glow around the page, which draws its own border.
    vec2 edge=abs(q)*(p_dimensions.xy+.64)-.5*p_dimensions.xy;
    float d=length(max(edge,0.))+min(0.,max(edge.x,edge.y));
    float halo=.064*spot(d,.032)+.013*spot(d,.095);
    if(neon()>0.) {
      // A tube around it, never thinner than the screen can show.
      float px=max(.0001,length(vec2(dFdx(d),dFdy(d)))), wide=max(.014,.9*px);
      float tube=min(1.,.02/wide)*spot(d-wide,wide), out_=smoothstep(-.5*px,.5*px,d);
      return neonOver(mix(neonCold*calmLight(),neonHue(p_tint),p_signal.x)*p_appear*(1.7*tube+.09*airLight()*out_*spot(d,.11)));
    }
    return vec4(mix(p_tint,white,.28),p_appear*step(0.,d)*halo*mix(calmLight(),1.,p_signal.x));
  }
  if(p_kind>1.5&&p_kind<2.5) {
    // It has a one-cell margin around what stands there.
    vec2 inset=abs(q*p_dimensions.xz)-(p_dimensions.xz*.5-1.);
    float outside=length(max(inset,vec2(0.)));
    float contact=.19*spot(outside,.14)+.46*spot(outside,.048);
    return vec4(p_tint,p_appear*contact*calmLight()*(1.-smoothstep(.72,1.,outside)));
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
    if(neon()>0.) {
      vec3 dark=neonDark(${rgb("deck")}+${rgb("line")}*.18*(.54+sheen))*(face>2.5?1.:.7);
      return vec4((dark+neonHue(p_tint)*(.5*edge+.05*rim))*roomLight(),1.);
    }
    vec3 c=${rgb("deck")}+(face>1.5?.7:1.)*${rgb("line")}*.18*(.54+sheen);
    if(face>2.5) c+=p_tint*.034*sheen;
    else c=c*(.53+.48*uv.y)+p_tint*.18*uv.y*uv.y;
    c+=mix(p_tint,${rgb("neutral")},.36)*(edge*.53+rim*.33);
    return vec4(c*roomLight(),1.);
  }
  float calm=mix(calmLight(),1.,p_signal.x);
  if(p_kind>3.5) {
    // A plate of dark glass with a number of lamps in it.
    float columns=floor(p_dimensions.x/p_dimensions.y*5.+.5);
    vec2 at=uv*vec2(columns,5.), cell=min(floor(at),vec2(columns-1.,4.)), in_=at-cell-.5, pixel=fp*vec2(columns,5.);
    float column=mod(cell.x,4.), place_=floor((columns-cell.x)/4.);
    float digit=mod(floor(p_signal.y/pow(10.,place_)+.001),10.);
    float bit=step(.5,mod(floor(digits[int(digit)]/exp2(14.-3.*(4.-cell.y)-column)+.0001),2.));
    vec2 in2=clamp((.4-abs(in_))/max(vec2(.001),pixel)+.5,0.,1.);
    float front=step(.5,face)*step(face,1.5), lamp=front*step(column,2.5)*in2.x*in2.y;
    vec3 own=neon()>0.?neonHue(p_tint):p_tint;
    vec3 c=own*(.012+lamp*mix(.025,1.,bit)+.18*edge)+lamp*bit*.3*(1.-2.*dot(in_,in_));
    return vec4(c*calm,p_appear*min(1.,.8+lamp));
  }
  float top=step(2.5,face), bevel=exp(-d*17.), pool=spot(uv.y,.17)*(1.-top);
  // The highest lamps are the brightest ones, and none is cut: the last one is
  // as much dimmer as the bar ends below its full height.
  // A small one is a piece of a pile, and a lamp as a whole.
  float piece=step(p_dimensions.y,${glsl(lampHigh)});
  float stack=step(2.5*${glsl(lampHigh)},p_dimensions.y), on=1., apart=0., level=1.;
  if(stack>.5) {
    float high=uv.y*p_dimensions.y/${glsl(lampHigh)}, all=p_dimensions.y/${glsl(lampHigh)};
    float row=top>.5?ceil(all-.02)-1.:min(floor(high),ceil(all-.02)-1.), px_=fp.y*all;
    float low=high-row;
    on=mix(.3,1.,clamp(all-row,0.,1.));
    level=mix(.5,1.,exp(-.35*max(0.,all-1.-row)));
    apart=(1.-top)*clamp((.13-min(low,1.-low))/max(.001,px_)+.5,0.,1.)*(1.-smoothstep(.3,.6,px_))*step(.02,high)*step(high,all-.13);
  }
  if(neon()>0.) {
    vec3 own=neonHue(p_tint);
    vec2 from=2.*q;
    float hot=exp(-dot(from*from,vec2(.9,0.)));
    float lamp=mix(mix(.16+.1*sheen+.5*pool,.6,piece),mix(.24,.66,hot)*level*on,stack)*(1.-.93*apart);
    vec3 c=neonDark(p_tint)*.06+own*(lamp+top*.35*on+.5*rim)+mix(own,vec3(max(own.r,max(own.g,own.b))),.3)*edge*(1.3+.9*top);
    return vec4(c*calm,p_appear*min(1.,mix(.5,.84,stack)+.3*edge));
  }
  vec3 c=p_tint*(.046+.086*sheen+.17*top+mix(mix(.52*pool,.5,piece),.34*level*on,stack)+.72*rim);
  c+=white*(.09*bevel+.05*pool*sheen+.69*edge);
  c*=(1.-.8*apart*(1.-edge))*calm;
  ippSetEmission(p_appear*white*.35*edge*calm);
  return vec4(c,p_appear*min(1.,mix(.58,.84,stack)+.13*top+edge*.67+rim*.45));
}`,
} satisfies Material;
