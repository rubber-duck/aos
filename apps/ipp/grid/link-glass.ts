// The material of the links between the blocks of a graph: one thin line each,
// see link-mesh.ts. A link at rest is dim glass and does not move. In every
// other case the light has a reason that can be named: the user looks at a block
// that it belongs to, an agent reports something about it, or it is being laid.
//
// dimensions  its length in units, and how long it takes to lay it in seconds
// home        where it begins, from the middle of the graph, and how much later
//             than the tile there it comes
// lights      of the user: a link of the block under the pointer, of the chosen
//             one, and 1 if there is any, so that the rest steps back
// states      what an agent reports about it: something runs, or it failed
// lost        1 while the connection is lost
import { arrivalClock, arrivalParameters } from "./arrival.ts";
import {
  gap,
  headLength,
  headReach,
  lineReach,
  linkFaces,
  longest,
  most,
  pitch,
  reach,
} from "./link-mesh.ts";
import { basics, glsl, helpers, lightOf, rgb } from "./shade.ts";
import type { Material } from "./types.ts";

/** A failed link ends in a bar across its way, and with a gap before it. */
const bar = 0.4,
  broken = 0.3;
const face = (name: keyof typeof linkFaces) => glsl(linkFaces[name]);
export const linkGlass = {
  parameters: {
    dimensions: "vec3",
    home: "vec3",
    lights: "vec4",
    states: "vec4",
    lost: "f32",
    ...arrivalParameters,
    arrivalLight: "vec3",
  },
  vertex: `${basics}
${arrivalClock}
flat out float age;
flat out float faceOf;
void materialVertex() {
  float bits=floor(a_color.z*32.+.5);
  faceOf=floor(bits/4.);
  age=arrivalAge(p_home.xy)-p_home.z;
  gl_Position=age<=0.?vec4(2.,2.,2.,1.):u_mvp*vec4(a_position,1.);
  // It lies on the steps. Of two links on the same tiles the one that is lit is
  // in front.
  float mine=max(max(p_lights.x,p_lights.y),max(p_states.x,p_states.y));
  gl_Position.z-=(.00006+.00004*mine)*gl_Position.w;
  v_position=a_position;
  v_color=a_color;
  v_normal=vec3(0.,1.,0.);
  // The number of the dash with the place inside of it, and the side.
  float wide=faceOf==${face("head")}?${glsl(headReach)}:${glsl(reach)};
  v_uv=vec2(a_color.y*${glsl(most)},(mod(bits,4.)-1.)*wide);
  v_weight=a_color.x*${glsl(longest)};
}`,
  fragment: `${helpers}
${arrivalClock}
flat in float age;
flat in float faceOf;
const vec3 you=${lightOf("you")}, agent=${lightOf("agent")}, failed=${lightOf("failed")};
vec4 materialFragment() {
  float s=v_weight, side=abs(v_uv.y), total=max(p_dimensions.x,.001);
  // It is laid from its source, and taken up from its target.
  float laid=age/max(p_dimensions.y,.001)*total-s;
  if(laid<=0.) discard;
  bool head=faceOf==${face("head")}, dashed=faceOf==${face("dashes")};
  float px=max(.0001,pixelSpan(vec2(v_uv.y)).x), back=total-s;
  // How much of a pixel is line, and how much of it is the dark beside it, which
  // keeps the line apart from the tiles and from a link that it crosses.
  float line, dark;
  if(head) {
    // A flat triangle, or a bar across the way when the link has failed.
    float t=v_uv.x, wide=${glsl(headReach)}*(1.-t), slope=${glsl(headReach / headLength)};
    float d=min((wide-side)/sqrt(1.+slope*slope),t*${glsl(headLength)});
    float pd=max(.0001,length(vec2(dFdx(d),dFdy(d))));
    line=clamp(d/pd+.5,0.,1.);
    float stop=covered((1.-t)*${glsl(headLength)}-${glsl(bar)},${glsl(lineReach)},pd)*covered(side,${glsl(headReach)},px);
    line=mix(line,stop,step(.02,p_states.y));
    dark=0.;
  } else {
    // It is never thinner than a pixel. From far away dashes melt together.
    float wide=max(${glsl(lineReach)},.55*px);
    line=covered(side,wide,px);
    dark=1.-smoothstep(wide,${glsl(reach)},side);
    if(dashed) {
      float f=fract(v_uv.x+.0005), pt=max(.0001,pixelSpan(vec2(v_uv.x)).x), dash=${glsl(1 - gap / pitch)};
      float on=clamp(min(f,dash-f)/pt+.5,0.,1.);
      line*=mix(on,dash,smoothstep(.2,.45,pt));
    }
    // One that has failed does not reach its end.
    float ps=max(.0001,pixelSpan(vec2(s)).x);
    float open=step(.02,p_states.y)*clamp((${glsl(headLength + broken)}-back)/ps+.5,0.,1.);
    line*=1.-open;
    dark*=1.-open;
  }
  // At rest it is dim glass, and a little lighter toward the target.
  float mine=max(p_lights.x,p_lights.y), apart=p_lights.w*(1.-mine);
  float far_=clamp(s/total,0.,1.);
  vec3 tint=mix(${rgb("line")},${rgb("cold")},.42);
  // The head is the part that says most, so it is the light one, as in a figure.
  vec3 c=head?mix(mix(${rgb("cold")},vec3(1.),.3)*.8,tint,p_states.y):tint*mix(.42,.56,far_);
  c*=(1.-.55*apart)*calmLight();
  // The user looks at a block of it.
  vec3 light=you*(max(steadyLight*p_lights.x,freshLight*.85*p_lights.y));
  // Something runs over it, or it has failed. The light grows toward the receiver
  // and stands still.
  light=max(light,agent*freshLight*p_states.x*mix(.35,1.,far_));
  light=mix(light,failed*freshLight*mix(.55,1.,far_),p_states.y);
  // It has just been laid, and cools down.
  if(!arrivalLeaves()) {
    float seconds=laid*p_dimensions.y/total;
    light=max(light,p_arrivalLight*freshLight*(1.-smoothstep(0.,2.*arrivalSettle,seconds)));
  }
  float lit=max(light.r,max(light.g,light.b));
  c=mix(c,light,min(1.,1.15*lit));
  vec3 glow=light*.34*lit*line;
  float solid=line*mix(1.-.3*apart,1.,min(1.,lit));
  float shade=.62*dark;
  float alpha=solid+shade*(1.-solid);
  c=c*solid/max(alpha,.001);
  float lamp=mix(1.,.55,p_lost);
  if(neon()>0.) {
    // A thin tube. At rest it is as cold and dim as the models that it joins.
    vec3 tube=mix(neonCold*(head?.9:mix(.28,.5,far_))*(1.-.5*apart)*calmLight(),neonHue(light)*5.5,min(1.,1.15*lit));
    ippSetEmission(tube*lamp*line/max(alpha,.001));
    return vec4(0.,0.,0.,alpha);
  }
  ippSetEmission(glow*lamp);
  return vec4(c*lamp,alpha);
}`,
} satisfies Material;
