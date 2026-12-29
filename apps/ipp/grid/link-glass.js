// The material of the links between the blocks of a graph: rows of small tiles,
// see link-mesh.js. A link at rest is dim glass and does not move. In every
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
import { arrivalClock, arrivalParameters } from "./arrival.js";
import {
  headLength,
  headReach,
  linkFaces,
  longest,
  most,
  reach,
} from "./link-mesh.js";
import { basics, glsl, helpers, lightOf, rgb } from "./shade.js";

/** How much of a link is in pieces when it has failed, in units. */
const torn = 1.1;
const face = (name) => glsl(linkFaces[name]);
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
  // The number of the tile with the place inside of it, and the side of the row.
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
  bool head=faceOf==${face("head")}, corner=faceOf==${face("corner")};
  bool square=mod(faceOf,2.)>.5 && !head, dashed=faceOf>1.5 && faceOf<3.5;
  // From one tile to the next this is 1, and "px" is a pixel of it.
  float t=v_uv.x, f=fract(t), pt=max(.0001,pixelSpan(vec2(t)).x);
  float pv=max(.0001,pixelSpan(vec2(v_uv.y)).x);
  float back=total-s, broken=p_states.y*step(back,${glsl(torn)})*(1.-smoothstep(${glsl(torn - 0.2)},${glsl(torn)},back)*.5);
  float shape, rim, ramp;
  if(head) {
    // A flat triangle, or a bar across the way when the link has failed.
    float wide=${glsl(headReach - 0.025)}*(1.-t), slope=${glsl(headReach / headLength)};
    float d=min((wide-side)/sqrt(1.+slope*slope),t*${glsl(headLength)}-.01);
    float px=max(.0001,length(vec2(dFdx(d),dFdy(d))));
    shape=clamp(d/px+.5,0.,1.);
    rim=clamp(1.5-abs(d/px-.8),0.,1.)*.8;
    float bar=covered((1.-t)*${glsl(headLength)}-.1,.035,px)*covered(side,${glsl(headReach - 0.02)},pv);
    shape=mix(shape,bar,step(.02,p_states.y));
    ramp=1.;
  } else {
    // The tile points forward by "tip" of itself. Seen from far away the row
    // melts into an even line.
    float gone=dashed?step(.5,mod(floor(t+.0005),2.)):0.;
    float shrink=.55*broken;
    float bend=(corner||square)?0.:.28*(side/.115);
    float low=(corner||square?.1:.26)-bend+.5*shrink*.7, high=(corner||square?.9:.98)-bend-.5*shrink*.7;
    float half_=.115*(1.-shrink);
    if(corner) { low=.1; high=.9; }
    float along=clamp((min(f-low,high-f))/pt+.5,0.,1.);
    float even=dashed?.36:.74;
    shape=mix(along*(1.-gone),even,smoothstep(.3,.7,pt))*clamp((half_-side)/pv+.5,0.,1.);
    float inner=min(min(f-low,high-f)/pt,(half_-side)/pv);
    rim=clamp(1.5-abs(inner-.8),0.,1.)*(1.-smoothstep(.12,.4,pt));
    ramp=square||corner?.6:clamp((f-low)/(high-low),0.,1.);
  }
  // At rest it is dim glass, and a little lighter toward the target.
  float mine=max(p_lights.x,p_lights.y), apart=p_lights.w*(1.-mine);
  bool plain=square||(corner&&!head);
  vec3 tint=mix(${rgb("line")},${rgb("accent")},.42);
  float grown=mix(.7,1.,clamp(s/total,0.,1.));
  vec3 c=tint*(.56+.3*rim)*grown*(1.-.5*apart);
  vec3 glow=vec3(0.);
  // The user looks at a block of it.
  vec3 light=you*(max(steadyLight*p_lights.x,freshLight*.85*p_lights.y));
  // Something runs over it. The light grows toward the receiver in every tile,
  // like that of a transfer on the ground, and stands still.
  light=max(light,agent*freshLight*p_states.x*(.3+.7*ramp*ramp));
  // It has just been laid, and cools down.
  if(!arrivalLeaves()) {
    float seconds=laid*p_dimensions.y/total;
    light=max(light,p_arrivalLight*freshLight*(1.-smoothstep(0.,2.*arrivalSettle,seconds)));
  }
  if(broken>0.) light=mix(light,failed*freshLight,min(1.,1.6*broken));
  float lit=max(light.r,max(light.g,light.b));
  c=mix(c,light*(.72+.28*rim),min(1.,1.15*lit));
  glow=light*(.16+.3*rim)*lit;
  float alpha=shape*mix(.92*(1.-.35*apart),1.,min(1.,lit));
  float lamp=mix(1.,.55,p_lost);
  ippSetEmission(glow*lamp);
  return vec4(c*lamp,alpha);
}`,
};
