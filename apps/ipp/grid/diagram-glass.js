// The material of a graph: the tiles, the rims and the packets of the floor it
// stands on, but darker, so that names and links stand out.
import { ground } from "../web/ground.mjs";
import { buildClock, buildSeconds, rise } from "./arrival.js";
import { faces, longest } from "./diagram-mesh.js";
import { helpers, rgb } from "./glass.js";

/** What a part is. */
export const forms = { steps: 0, block: 1, link: 2, symbol: 3 };

// The steps build up like the floor, from the middle to both ends. Each block
// grows as soon as its tile is in place, and the links follow at the end.
const blockDelay = 0.75 * rise,
  linkDelay = 1.6 * rise,
  drawing = 0.5;
export const delays = {
  [forms.steps]: 0,
  [forms.block]: blockDelay,
  [forms.symbol]: blockDelay,
  [forms.link]: linkDelay,
};
/** How long a graph takes to build up, and when its names can appear. */
export function graphSeconds([width, , depth]) {
  const steps = buildSeconds({ width, depth });
  return {
    all: steps + linkDelay + drawing,
    names: steps - rise + blockDelay + 0.15,
  };
}

export const parameters = {
  // The size of the graph in units, and of a unit in cells.
  plan: "vec3",
  scale: "f32",
  // Width, height and emphasis of a block, or the length of a link.
  size: "vec3",
  // Where the part is, from the middle of the graph, and its delay.
  place: "vec3",
  form: "f32",
  seconds: "f32",
  // Corner radius on a block. Which packets run on a link.
  line: "f32",
  // Two lights, from 1 for what is chosen to -1 for what steps back, and
  // whether the part needs attention. How far it has turned to the second.
  lights: "vec3",
  fade: "f32",
  idle: "f32",
  appear: "f32",
};

const lit = `float lit() { return mix(p_lights.x,p_lights.y,p_fade); }`;
export const vertex = `${buildClock}
${lit}
void materialVertex() {
  vec3 p=a_position;
  float age=1000.;
  // The pieces of the steps meet at the edges of the cells.
  vec2 whole=floor(p.xz+.5);
  if(p_form<.5 && built()) p.xz=mix(p.xz,whole,step(abs(p.xz-whole),vec2(.005)));
  if(!built()) {
    vec2 middle=p_form<.5?floor(p.xz)+.5-.5*p_plan.xy:p_place.xy;
    age=p_appear*p_seconds-p_place.z-buildLead-buildWave(middle,p_plan.xy);
    if(p_form<1.5) p.y*=smoothstep(0.,buildRise,age);
  }
  gl_Position=u_mvp*vec4(p,1.);
  if(age<=0.) gl_Position=vec4(2.,2.,2.,1.);
  // Lines lie on a front and links on tiles. Of two links on the same tiles the
  // one that is lit is in front.
  if(p_form>1.5) gl_Position.z-=(.00004+.00003*lit())*gl_Position.w;
  v_position=a_position;
  v_color=a_color;
  v_weight=age;
}`;

export const fragment = `
${helpers}
${ground(rgb)}
${buildClock}
${lit}
vec4 materialFragment() {
  float face=floor(v_color.z*8.+.5);
  vec2 uv=v_color.xy;
  vec3 ice=${rgb("accent")},deck=${rgb("deck")},line=${rgb("line")};
  // What needs attention has the yellow light of a floor that waits.
  ice=mix(ice,${rgb("amber")},p_lights.z);
  vec3 white=mix(ice,${rgb("text")},.57);
  float hot=max(0.,lit()),dim=max(0.,-lit());
  // A part glows while it moves and cools down in its place.
  float fresh=built()?0.:1.-smoothstep(buildRise,buildRise+2.*buildSettle,v_weight);
  vec3 c;
  if(p_form>2.5) {
    c=mix(mix(line,ice,.75),white,hot);
    ippSetEmission(c*.25*hot);
    return vec4(c,1.);
  }
  if(p_form>1.5) {
    float along=uv.x*${longest.toFixed(1)};
    if(!built() && along>p_size.x*v_weight/${drawing.toFixed(2)}) discard;
    float shade=face==${faces.top}.?1.:.72;
    vec3 rest=mix(line,ice,.62)*.8;
    c=mix(rest,mix(ice,white,.35),hot)*shade*(1.-.62*dim);
    // The same packets as on the ground, but always towards the target.
    vec2 light=awake()*packet(along*p_scale,p_line,0.,.35)*(1.-.7*dim);
    c+=ice*.5*light.x+${rgb("text")}*.6*light.y;
    ippSetEmission(ice*(.34*hot+.5*fresh)*shade+ice*.55*light.y);
    return vec4(c,1.);
  }
  if(face==${faces.tread}.) {
    vec2 g=v_position.xz;
    vec2 pixel=pixelSpan(g);
    vec2 near=1.-smoothstep(vec2(.15),vec2(.38),pixel);
    vec3 shape=tileShape(g,pixel,near);
    float level=tileLevel(floor(g));
    c=${rgb("ground")}*.5+deck*(.5+.32*level)*shape.x;
    c+=mix(line,ice,.25)*((.14+.3*level)*shape.y+.04*level*shape.z);
    c+=mix(ice,white,.4)*fresh*(.5*shape.y+.06*shape.x);
    ippSetEmission(ice*fresh*.4*shape.y);
    return vec4(c,1.);
  }
  // How far the nearest edge is, in pixels.
  float edge;
  if(face==${faces.cut}.) {
    vec2 a=abs(uv-.5)*p_size.xy,h=.5*p_size.xy;
    vec2 q=a-h+p_line;
    float d=p_line==0.
      ?min(h.y-a.y,(h.x-a.x-a.y)*.7071)
      :p_line-length(max(q,vec2(0.)))-min(0.,max(q.x,q.y));
    edge=max(0.,d)/max(.00001,length(vec2(dFdx(d),dFdy(d))));
  } else {
    vec2 px=min(uv,1.-uv)/pixelSpan(uv);
    edge=face==${faces.round}.?px.x:min(px.x,px.y);
  }
  float rim=clamp(1.35-abs(edge-.35),0.,1.);
  float halo=exp(-.5*edge);
  if(p_form<.5) {
    // The front of a step is one plain face with one border.
    c=deck*(.42+.3*uv.y)*(face==${faces.side}.?.8:1.);
    c+=ice*(.15*rim+.045*halo)+white*fresh*.4*rim;
    ippSetEmission(ice*fresh*.3*rim);
    return vec4(c,1.);
  }
  float top=face==${faces.top}.?1.:face==${faces.round}.?smoothstep(.55,1.,uv.y):0.;
  float front=face==${faces.front}.||face==${faces.cut}.?1.:0.;
  float sheen=spot(uv.x+.33*uv.y-.18,.23)+.53*spot(uv.x-.44*uv.y-.71,.21);
  c=deck*(.74+.16*uv.y+.25*top)+line*(.1+.2*top+.05*sheen*(1.-front));
  c+=ice*(.02+.09*top+.4*rim+.09*halo)+white*.12*rim;
  // Emphasis changes the resting surface. Focus and attention stay distinct.
  float strong=max(0.,p_size.z);
  c*=1.+.38*min(0.,p_size.z);
  c+=strong*(ice*(.12+.14*top+.26*halo)+white*.24*rim);
  // Chosen, it fills with the color of a chosen control.
  c=mix(c,${rgb("focus")}*(.8+.25*uv.y+.9*top)+ice*(.25*top+.12*halo),hot);
  c+=(ice*.6+white*.3)*hot*rim+ice*p_lights.z*(.05+.5*rim+.12*halo);
  c+=mix(ice,white,.4)*fresh*(.12+.7*rim);
  ippSetEmission(ice*rim*(.1+.2*strong+.45*hot+.6*fresh+.4*p_lights.z));
  return vec4(c,1.);
}`;
