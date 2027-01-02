// The material of what a graph is built of: its steps and its blocks. A step is a
// part of the floor that stands higher: it is a stack of the same tiles on the
// same grid, see tile-glass.ts. The light on a block has the same causes as on a
// tile, and the vertex shader works it out from a few numbers that springs move.
// How its figure moves is in motion.ts.
//
// dimensions  width, height and depth in units of the graph
// home        the middle of a block or the corner of a step, from the middle of
//             the graph, and how much later than its tile it comes, in seconds
// base        how far below its foot a step rises from, and for a block how high
//             the figure on it is
// tile        how many units a tile of a step has along X and Z, and along Y
// top         how high a step is now, while it gets another height
// figure      how large a cell of the figure on a block is, and how high that
//             stands above the foot of the block
// raise       how far a block stands above its place
// line        the radius of its corners, and its emphasis from -1 to 1
// lights      the light of the user: under the pointer, chosen, a neighbor of
//             one of these, and 1 if there is any, so that the rest steps back
// states      what an agent reports about it: busy, failed, done and waiting
// lost        1 while the connection is lost
import { ground, groundBreath, idleSeconds, tileSize } from "../web/ground.mjs";
import { arrivalClock, arrivalParameters } from "./arrival.ts";
import { faces } from "./diagram-mesh.ts";
import { figureMotion } from "./motion.ts";
import {
  basics,
  glsl,
  helpers,
  lightOf,
  rgb,
  shine,
  shining,
} from "./shade.ts";
import { shellGlsl } from "./solid.ts";
import { tileGlass } from "./tile-glass.ts";
import type { Material } from "./types.ts";

/** What a part is. */
export const forms = { step: 0, block: 1, sign: 2 };

/** In the night a model is made of light: another material draws it then. */
const is = (name: keyof typeof faces) => `face==${glsl(faces[name])}`;
const isFigure = (["core", "shell", "glass"] as const).map(is).join(" || ");
export const diagramGlass = {
  parameters: {
    dimensions: "vec3",
    home: "vec3",
    base: "f32",
    tile: "vec2",
    top: "f32",
    figure: "vec2",
    raise: "f32",
    line: "vec2",
    lights: "vec4",
    states: "vec4",
    kind: "f32",
    idle: "f32",
    lost: "f32",
    ...arrivalParameters,
    arrivalLight: "vec3",
  },
  vertex: `const float hologram=0.;
${basics}
${groundBreath}
${shine}
${arrivalClock}
${figureMotion}
${shellGlsl}
flat out vec3 rimLight;
flat out vec3 faceLight;
// How much it is a part of what the user looks at, and how much of a plate.
flat out vec3 look;
// The way the camera looks, in units of the graph. For a step where it looks.
flat out vec3 eye;
flat out float level;
// The place on a step, in tiles.
out vec2 plan;
// The light of a part that moves.
out float working;
// How much a bent face looks at the viewer. It is 0 at its outline.
out float facing;
void materialVertex() {
  vec3 p=a_position;
  float face=faceIn(a_color.z), tone=a_color.y;
  bool step_=p_kind<.5;
  vec2 own=step_?(floor(p.xz/p_tile.x)+.5)*p_tile.x:vec2(0.);
  vec2 middle=own+p_home.xy;
  float age=arrivalAge(middle)-p_home.z;
  float k=clamp(age/arrivalRise,0.,1.), below=pow(1.-k,3.);
  // It passes its place a little and locks in. One that goes only lets go.
  float over=arrivalLeaves()?0.:.24*sin(3.14159265*smoothstep(.3,1.,k));
  Shine s=Shine(vec3(0.),vec3(0.));
  float up=0., since=age-arrivalRise, nth=0.;
  working=0.;
  facing=1.;
  vec2 lanes=a_color.xy;
  if(step_) {
    // The stack grows out of the ground it stands on. Its top layer takes the
    // others along, and leaves each where it belongs.
    nth=max(0.,ceil(p.y/p_tile.y-.02)-1.);
    float last=p_dimensions.y-p_tile.y, foot=p_tile.y+p_base, all=last+foot;
    float mine=nth*p_tile.y, now=min(last,p_top-p_tile.y);
    p.y+=min(mine,min(now,all*(1.-below)-foot))-mine;
    if(p.y>0.) p.y+=.35*over*(nth+1.)*p_tile.y/p_dimensions.y;
    since=age-arrivalRise*(1.-pow(max(0.,1.-(mine+foot)/all),.33333));
  } else {
    up=p_raise+over-(p_dimensions.y+p_base+.02)*below;
    // Of a foot only the upper edge goes up. The block stands on it.
    if(${is("foot")}) p.y+=a_color.y>.5?max(0.,up):0.;
    else p.y+=up;
    if(${is("shell")}) {
      vec3 ray=normalize(vec3(u_mvp[0].z,u_mvp[1].z,u_mvp[2].z));
      facing=dot(shellNormal(a_color.x),ray.y>0.?ray:-ray);
      lanes.x=shellAway(a_color.x);
    }
    if(${is("glass")} || ${is("core")} || ${is("shell")}) {
      vec3 at=vec3(.5*p_dimensions.x,p_figure.y,.5*p_dimensions.z);
      vec3 q=(a_position-at)/p_figure.x;
      tone=toneIn(a_color.y);
      working=figureMove(q,moveIn(a_color));
      p+=at+q*p_figure.x-a_position;
    }
    // Chosen it is filled. Under the pointer only its rim is lit.
    shine(s,youLight,freshLight*p_lights.x,.25);
    shine(s,youLight,steadyLight*p_lights.y,1.6);
    shine(s,youLight,traceLight*p_lights.z*(1.-max(p_lights.x,p_lights.y)),0.);
    // At work it is full, like the steps on a floor. Done it has a broad frame.
    shine(s,agentLight,freshLight*p_states.x,.8);
    shine(s,failedLight,freshLight*p_states.y,0.);
    shine(s,doneLight,freshLight*p_states.z*calmLight(),.06);
    shine(s,waitsLight,freshLight*p_states.w,1.);
  }
  // It glows while it moves and flashes as it locks in.
  float hot=1.-smoothstep(0.,arrivalSettle,since);
  float flash=hot*hot*smoothstep(-.25*arrivalRise,0.,since);
  if(!arrivalLeaves()) shine(s,p_arrivalLight,hot*mix(steadyLight,1.2*freshLight,flash),step_?.1:.25);
  float mine=max(p_lights.x,max(p_lights.y,p_lights.z));
  // What failed is dark, and so is what works as long as its light is off.
  look=vec3(p_lights.w*(1.-mine),p_states.z-p_states.y,min(1.,p_states.y+p_states.x));
  rimLight=s.rim;
  faceLight=s.face;
  bool there=age>0.;
  if(hologram>.5) {
    there=there && neon()>0.;
    if(!(${isFigure})) {
      // The light that carries a model stands on the edges of its block.
      there=there && (${is("front")} || ${is("side")}) && p_figure.x>0.;
      p.y+=p_dimensions.y+a_color.y*(1.35*p_figure.x*7.-p_dimensions.y);
    }
  } else if(neon()>0. && (${isFigure})) there=false;
  gl_Position=there?u_mvp*vec4(p,1.):vec4(2.,2.,2.,1.);
  // A sign lies on the front of its block.
  if(p_kind>1.5) gl_Position.z-=.00004*gl_Position.w;
  plan=(own+(a_position.xz-own)/${glsl(tileSize)})/max(p_tile.x,.001);
  eye=step_?eyeOnGround():normalize(vec3(u_mvp[0].z,u_mvp[1].z,u_mvp[2].z));
  // It breathes with the ground like a floor, but only in its light: links and
  // blocks stand on it.
  vec2 place=(u_model*vec4(own.x,0.,own.y,1.)).xz-.5;
  // In a stack that goes from layer to layer.
  level=mix(1.,.5+.4*groundSwell(place+vec2(0.,2.4*nth)),awake()*(1.-groundLost()));
  v_position=step_?(u_model*vec4(p,1.)).xyz:p;
  v_color=vec3(lanes.x,tone,face/16.);
  v_normal=lookOnGround();
  v_uv=lanes;
  // What has sunk into the step below does not show.
  v_weight=p_kind==1.?p.y:1.;
}`,
  fragment: `${helpers}
${ground(rgb)}
${shining}
${tileGlass}
flat in vec3 rimLight;
flat in vec3 faceLight;
flat in vec3 look;
flat in vec3 eye;
flat in float level;
in vec2 plan;
in float working;
in float facing;
vec4 finished(vec3 c, vec3 glow) {
  float lamp=mix(1.,.55,groundLost());
  if(neon()>0.) c=neonDark(c);
  ippSetEmission(glow*lamp);
  return vec4(c*lamp,1.);
}
vec4 materialFragment() {
  if(v_weight<-.001) discard;
  float face=floor(v_color.z*16.+.5);
  // A face that is almost flat while it rises can miss its range by far.
  vec2 uv=clamp(v_color.xy,0.,1.);
  vec3 deck=${rgb("deck")},line=${rgb("line")},accent=${rgb("cold")};
  vec3 tint=mix(line,accent,.4), glow=vec3(0.), c;
  if(${is("stroke")}) {
    c=mix(tint,${rgb("text")},.35)*(1.-.45*look.x)*calmLight()+.5*rimLight;
    return finished(c,.12*rimLight);
  }
  if(p_kind<.5) {
    groundEye=eye;
    float lamp=tileLamp(v_position.xz);
    // Between the tiles it is dark.
    if(${is("foot")}) return vec4(deck*.2*lamp,1.);
    bool top=${is("tread")}, across=${is("side")};
    vec2 dim=(top?p_dimensions.xz:vec2(across?p_dimensions.z:p_dimensions.x,p_tile.y))/p_tile.x;
    TileGlass t=tileGlass(top,across,uv,pixelSpan(uv),dim,plan,v_normal,line,level,${is("cut")}?1.:0.,0.);
    c=t.color+shining(rimLight,faceLight,t.outline,top,uv.y,glow);
    if(neon()>0.) {
      c=neonDark(c);
      if(top) ippSetReflection(vec3(0.,1.,0.),mix(.18,.42,hash(floor(plan)+.5)),.8*neonWet(v_normal));
    }
    ippSetEmission(glow);
    return vec4(c*lamp,1.);
  }
  if(${is("foot")}) {
    c=deck*(.3+.3*uv.y)+faceLight*.05*uv.y;
    c+=rimLight*.5*smoothstep(.4,1.,uv.y);
    return finished(c,rimLight*.1*uv.y);
  }
  // How far the nearest edge is, in units and in pixels.
  float away, pixels;
  vec2 size=p_dimensions.xy;
  bool core=${is("core")}, shell=${is("shell")}, figure=core || shell || ${is("glass")};
  if(figure) {
    away=uv.x;
    pixels=away/max(.00001,length(vec2(dFdx(away),dFdy(away))));
    // What is round has a line where it turns away.
    if(shell) pixels=min(pixels,max(0.,facing)/max(.00001,length(vec2(dFdx(facing),dFdy(facing)))));
  } else if(${is("cut")}) {
    vec2 a=abs(uv-.5)*size, h=.5*size, q=a-h+p_line.x;
    away=p_line.x==0.
      ?min(h.y-a.y,(h.x-a.x-a.y)*.7071)
      :p_line.x-length(max(q,vec2(0.)))-min(0.,max(q.x,q.y));
    away=max(0.,away);
    pixels=away/max(.00001,length(vec2(dFdx(away),dFdy(away))));
  } else {
    vec2 gap=min(uv,1.-uv), px=gap/pixelSpan(uv);
    vec2 dim=${is("side")}?vec2(p_dimensions.z,size.y):${is("front")}?size:p_dimensions.xz;
    bool round_=${is("round")};
    pixels=round_?px.x:min(px.x,px.y);
    away=round_?gap.x:min(gap.x*dim.x,gap.y*dim.y);
  }
  float edge=clamp(1.35-abs(pixels-.35),0.,1.);
  float rim=exp(-pixels*.5)*.12+exp(-away*8.)*.06;
  // A block is lighter than the steps, but its rims are as dim as all glass.
  float top=${is("top")}?1.:${is("round")}?smoothstep(.55,1.,uv.y):0.;
  float sheen=spot(uv.x+.33*uv.y-.18,.23)+.53*spot(uv.x-.44*uv.y-.71,.21);
  float strong=max(0.,p_line.y), weak=max(0.,-p_line.y);
  c=deck*(.55+.35*uv.y+.2*top)+line*(.02+.04*uv.y+.02*top+.13*sheen);
  // Its top consists of the tiles that it covers.
  if(${is("top")} && !figure) {
    vec2 seams=tileLines(uv*p_dimensions.xz/${glsl(2)});
    c+=tint*.16*max(seams.x,seams.y)*(1.-edge);
  }
  // A figure knows itself how much light each of its faces takes.
  if(figure) {
    top=uv.y;
    c=deck*(.3+.7*top)+line*(.09*top+.1*sheen);
  }
  // Light on a rim takes the place of its own.
  float lit=min(1.,1.4*max(rimLight.r,max(rimLight.g,rimLight.b)));
  c+=tint*(.015+.05*top+((figure?.85:.7)*edge+rim)*(1.-lit))*(1.+.55*strong);
  // A lamp has the color of the lines, and shines once its block has light.
  if(core) {
    vec3 lamp=mix(tint,${rgb("text")},.18*top*top)*(1.05+.4*edge);
    c=mix(lamp,lamp*.3+1.2*rimLight,lit)*(.08+.92*top*top);
    glow+=.55*rimLight*top;
  }
  c*=(1.-.38*weak)*(1.-.45*look.x)*(1.-.35*look.z)*roomLight();
  // Finished, it has a broad frame, which can be told without its color.
  float frame=figure?0.:max(0.,look.y)*covered(away-.06,.06,away/max(pixels,.001));
  // And what failed has a line through it, like a step on a floor.
  if(${is("top")} && !figure) {
    float row=uv.y*p_dimensions.z;
    frame=max(frame,min(1.,max(0.,-1.7*look.y))*covered(row-.5*p_dimensions.z,.07,pixelSpan(vec2(row)).x));
  }
  vec3 moves=working*steadyLight*${lightOf("agent")};
  // At night the front stays dark enough for its name.
  vec3 fill=neon()>0.?(top<.5?.14:.34)*faceLight:faceLight;
  neonAt=uv*(${is("top")}?p_dimensions.xz:${is("side")}?p_dimensions.zy:p_dimensions.xy)/max(p_tile.x,1.);
  neonFine=12.;
  c+=shining(rimLight+moves,fill+.5*moves,clamp(max(edge+rim,frame),0.,1.),top>.5,uv.y,glow);
  return finished(c,glow);
}`,
} satisfies Material;

/**
 * The model of a node at night: a hologram that its block projects. It is only
 * light, so what is behind a part shines through it, and the order does not
 * matter. Lines run across it like across a screen.
 */
export const hologramGlass = {
  parameters: diagramGlass.parameters,
  vertex: diagramGlass.vertex.replace("hologram=0.", "hologram=1."),
  fragment: `${helpers}
flat in vec3 rimLight;
flat in vec3 faceLight;
flat in vec3 look;
in float working;
in float facing;
// Lines across, "n" on a unit. From far away they are one light.
float across(float y, float n) {
  float q=y*n, px=max(.0001,fwidth(q));
  return mix(.5-.5*cos(6.2831853*q),.5,smoothstep(.2,.5,px));
}
vec4 materialFragment() {
  float face=floor(v_color.z*16.+.5);
  vec2 uv=clamp(v_color.xy,0.,1.);
  float own=max(rimLight.r,max(rimLight.g,rimLight.b)), lit=min(1.,1.5*own);
  // Without a state it is dim and cold. Beside what the user looks at it is dimmer.
  vec3 light=mix(neonCold*.5*(1.-.5*look.x)*calmLight(),neonHue(rimLight),lit);
  light+=neonHue(working*steadyLight*${lightOf("agent")});
  float lines=across(v_position.y,11.);
  // While its node does something a bright band runs up through it.
  float band=fract(p_idle*${glsl(idleSeconds)}/2.6)*9.-2.;
  lines*=1.+.9*step(.00001,p_idle)*spot(v_position.y-band,.5);
  vec3 c;
  if(!(${isFigure})) {
    // What carries it stands on the edges of the block and ends in the air.
    float column=across((${is("side")}?p_dimensions.z:p_dimensions.x)*uv.x,9.);
    float ends=smoothstep(0.,.2,uv.x)*smoothstep(0.,.2,1.-uv.x);
    c=light*(.07+.26*lit)*exp(-3.2*uv.y)*(1.-uv.y)*(.35+1.3*column)*(.5+lines)*ends;
  } else {
    bool core=${is("core")}, shell=${is("shell")};
    float away=uv.x, pixels=away/max(.00001,length(vec2(dFdx(away),dFdy(away))));
    if(shell) pixels=min(pixels,max(0.,facing)/max(.00001,length(vec2(dFdx(facing),dFdy(facing)))));
    float edge=clamp(1.5-abs(pixels-.5),0.,1.), rim=exp(-pixels*.16);
    float turned=shell?pow(1.-clamp(facing,0.,1.),2.):0.;
    float body=core?1.1+1.2*uv.y:.06+.15*uv.y+.34*turned;
    c=light*(body*(.45+1.1*lines)+(core?0.:3.6*edge+.42*rim));
    // Its front is the sign. The sides only say how deep it is, and what is
    // behind shows through, but less.
    vec3 flat_=cross(dFdx(v_position),dFdy(v_position));
    if(!shell) c*=mix(core?.8:.3,1.,smoothstep(.35,.8,abs(flat_.z)/max(.0000001,length(flat_))));
    if(!gl_FrontFacing) c*=core?.35:.16;
  }
  float alpha=.01*clamp(max(c.r,max(c.g,c.b)),.01,1.);
  return vec4(c*(1.-.5*smoothstep(0.,.7,1.-abs(p_lost-1.)))/alpha,alpha);
}`,
} satisfies Material;
