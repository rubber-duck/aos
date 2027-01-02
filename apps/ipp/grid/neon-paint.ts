import { strength } from "../web/language.mjs";
import { colorsOf } from "../web/cyber-glass.mjs";
import {
  cellsPaint,
  is,
  kinds,
  lampsPaint,
  leadPaint,
  logoPaint,
  lookPaint,
} from "./cyber-paint.ts";
import { colorIn, glsl, lightOf } from "./shade.ts";

// Panels and controls in the neon look: smoked glass with a tube bent around it.
// The parts, their paint values and what they say are those of cyber-paint.ts.
// Only the light is another one:
//
// - A tube that is off is thin glass, and the main one is always on.
// - Under the pointer the tube is switched on. It flickers once, like any neon.
// - Lit, it is white inside. Its color is in the air around it and on the glass.
// - What is chosen has gas behind all of its face.
//
// The Shell is drawn after the bloom of the camera, so all of this light is
// painted here. It reaches this far out of a part, in pixels:
export const airRoom = 12;

const { steady, trace } = strength;
const night = colorsOf(true).palette;
const rgb = (name: keyof typeof night) => colorIn(night[name]);

// "d" is how far a place is from a tube, in pixels. The core has the color of
// the light and almost the white of its middle.
const tube = `
  float inTube=1.-smoothstep(wide-.55*px,wide+.55*px,abs(d));
  float air=airy*(.62*exp(-.62*abs(d))+.19*exp(-.19*abs(d)));`;

// The middle of a lamp that is on: brighter than its light and a little white,
// but still of its color.
const middleOf = (light: string) => `min(vec3(1.),1.4*${light}+.16*strong)`;

export const neonPaint = `
float kind=data.x>0.?data.x:p_profile.z;
if(kind==0.) return color;
${lookPaint}
if(${is("logo")}) {${logoPaint(`
    float off=max(0.,d)/pixel, glow=airy*calm*(.36*exp(-.4*off)+.07*exp(-.15*off))*(1.-smoothstep(5.,11.,off));
    if(cover<.999&&result.a<.999) result=vec4(mix(own,result.rgb,result.a/max(.001,max(result.a,glow))),max(result.a,glow));`)}
}
vec2 fp=max(vec2(.02),vec2(length(vec2(dFdx(position.x),dFdy(position.x))),length(vec2(dFdx(position.y),dFdy(position.y)))));
vec2 line=max(vec2(1.),fp);
float px=max(fp.x,fp.y), wide=max(.85,.7*px);
vec2 uv=position/size;
vec3 light=color.rgb;
const vec3 cold=${rgb("cold")}, white=vec3(1.);
vec3 deck=${rgb("deck")}*mix(1.,.7,hush), glass=${rgb("line")}*calm, neutral=${rgb("neutral")}*calm;
if(${is("ring")}) {
  // A ring is one tube itself.
  float d=edge+1.6;
  float inside=1.-smoothstep(.2,1.5,abs(d)), strong=max(light.r,max(light.g,light.b));
  return vec4(mix(light*.5,mix(light,vec3(strong),.5),inside),color.a);
}
if(${is("mark")}) {
  // Chart marks, as in cyber-paint.ts.
  // A bar without a scale has nothing around it.
  if(data.y<.5&&any(greaterThan(abs(uv-.5),vec2(.5)))) return vec4(0.);
  float strong=max(light.r,max(light.g,light.b));
  if(data.y<.5&&(size.y<=14.||size.x<=5.)) {
    float stroke=clamp(.5+(1.3+edge)/max(.05,fwidth(edge)),0.,1.);
    return vec4(mix(light*(.16+.3*(1.-uv.y)),mix(light,vec3(strong),.22),stroke),color.a);
  }
${lampsPaint}
  // A lamp that is off is smoked glass. Only light has a color.
  vec3 off=deck*.8+glass*(.1+.12*hot)+light*.008;
  vec3 c=mix(off,mix(light*.62,${middleOf("light")},hot*level)*level,lit)+light*.34*leak*(.35+.65*hot);
  if(!meter) return vec4(mix(light*.3,c,lamp),color.a*max(lamp,.4*lit));
  // Around the meter there is the light of the lamps that are on.
  float shine=airy*min(1.,2.*at)*min(1.,at-row+.5)*step(row-.5,at)*.17*exp(-.55*beside)*(1.-smoothstep(5.,8.,beside))*level;
  float inside=clamp(.5-beside/fp.x,0.,1.)*clamp(high/fp.y+.5,0.,1.)*clamp(position.y/fp.y+.5,0.,1.);
  shine*=step(0.,high)*step(0.,position.y);
  c=mix(deck*.5+light*(.13*lit*level+.05*leak),c,lamp);
  return vec4((c*inside+light*shine*(1.-inside))/max(.001,inside+shine*(1.-inside)),color.a*(inside+shine*(1.-inside)));
}
if(${is("focus", "line")}) {
  // A white tube of its own, a little apart from the control and its front.
  vec2 from=vec2(0.), to=size+vec2(0.,data.y);
  if(${is("line")}) { from=max(p_light.xy,vec2(6.)); to=min(p_light.zw,size-6.); }
  vec2 q=abs(position-.5*(from+to))-.5*(to-from)-4.+5.;
  float d=length(max(q,0.))+min(max(q.x,q.y),0.)-5.;
  if(abs(d)>18.) return vec4(0.);
  wide=max(1.,.75*px);
  ${tube}
  air*=.8*(1.-smoothstep(12.,18.,abs(d)));
  return vec4(mix(cold*.55+white*.45,white,inTube),color.a*min(1.,inTube+air));
}
if(${is("lead")}) {
${leadPaint}  wide=max(1.3,.75*px);
  ${tube}
  air*=1.-smoothstep(11.,18.,abs(d));
  return vec4(mix(light,white,.75*inTube*run),color.a*run*min(1.,inTube+air));
}
if(${is("cells", "run")}) {
  ${cellsPaint("i=clamp(i,0.,count-1.)")}
  // A row of lamps. One that is on is white in its middle.
  float out_=length(max(vec2(max(-left,-right),max(-position.y,position.y-size.y)),0.));
  vec3 own=light;
  if(whole) own=mix(${lightOf("done")}*calm,light,flags>3.5?fresh:0.);
  if(failed&&here) own=${lightOf("failed")};
  float strong=max(own.r,max(own.g,own.b));
  float lamp=1.-smoothstep(0.,1.3,length(vec2(whole?0.:(left-right)/(left+right),2.*uv.y-1.)));
  float newest=here||i==next-1.?fresh:0.;
  vec3 c=mix(deck*.55,glass*.9,rim);
  if(here&&running&&!failed) c=mix(c,${middleOf("own")}*seen,rim)+own*.05;
  vec3 on=mix(own*.7,${middleOf("own")},lamp)*seen*level*mix(${glsl(steady + 0.2)},1.,newest);
  c+=own*seen*(.006+.34*leak*(.4+.6*lamp))*(1.-.6*rim);
  // One plate in a broad frame. Only its frame has the light of a lamp.
  if(whole) on=mix(own*seen*.2,mix(own,vec3(strong),.35)*seen*mix(.85,1.,fresh),rim);
  c=mix(c,on,lit);
  if(failed&&here) {
    rim=max(rim,clamp((.75*line.y-abs(position.y-.5*size.y))/fp.y+.5,0.,1.))*struck;
    c=mix(own*.14*struck,mix(own,vec3(strong),.3),rim)*seen;
  }
  float shines=max(lit,here&&(running||failed)?.5:0.)*seen;
  float air=airy*shines*(.24*exp(-.6*out_)+.03*exp(-.18*out_))*(1.-smoothstep(6.,11.,out_))*(1.-cover);
  return vec4((c*cover+own*air)/max(.001,cover+air),color.a*(cover+air));
}
float front=data.y, on=clamp(data.z,0.,1.), face=clamp(data.z-1.,0.,1.)*(1.-.75*hush);
float up=max(0.,-data.w), down=${is("slab")}?0.:clamp(data.w,0.,1.1);
// The hand switches the tube on, unless a light already says more.
float hand=min(1.,up+down)*(1.-min(1.,on/${glsl(trace)}));
float spark=1.-.7*step(.5,up)*step(up,.68)-.5*step(.8,up)*step(up,.9);
vec2 lo=vec2(p_profile.x), hi=size-p_profile.x;
bool control=kind<${glsl(kinds.well)}, row=${is("tile", "option")}, lost=(control||${is("well")})&&unknown;
bool page=${is("slab")}, hole=${is("well", "pick")};
// A block first loses its front and then lies in the page. A row has no front.
float high=control?front*max(0.,1.-2.*down)+2.*up:0.;
float deep=control?3.*(row?down:clamp(2.*down-1.,0.,1.1)):0.;
float round_=min(page?5.:3.5,.2*min(hi.x-lo.x,hi.y-lo.y));
vec2 mid=.5*(lo+hi), q=abs(position-mid)-.5*(hi-lo)+round_;
float away=length(max(q,0.))+min(max(q.x,q.y),0.)-round_;
// The same with its front below.
vec2 foot=vec2(0.,.5*high), r=abs(position-mid-foot)-.5*(hi-lo)-foot+round_;
float outer=length(max(r,0.))+min(max(r.x,r.y),0.)-round_;
float cover=clamp(.5-outer/px,0.,1.), top=clamp(.5-away/px,0.,1.);
float opacity=color.a*p_profile.y;
if(${is("option")}) opacity*=min(1.,on+up+down);

// Whose light is in the tube, and how much of it.
// The World has a tube around a whole page, so that needs none of its own.
bool framed=page&&data.w>.5;
float idle=${is("main")}?.62:page&&!framed?.34:0.;
vec3 lit=cold*idle*calm*(1.-max(hand,on))+white*.92*hand*spark*(lost?0.:1.)+light*on;
float strong=max(lit.r,max(lit.g,lit.b));
vec3 hue=lit/max(.001,strong);
// White glows a little in the color of the glass, like everything in this air.
float pale=smoothstep(.55,.95,min(hue.r,min(hue.g,hue.b)));
hue=mix(hue,cold,.46*pale);
float d=away+wide;
${tube}

// The glass.
vec3 c;
if(hole) c=deck*(.3+.2*uv.y);
else if(page) c=deck*(1.-.28*uv.y)+cold*.006*(1.-uv.y)*(data.x==0.?4.:1.);
else c=deck*(row?1.2:1.65-.4*uv.y)+cold*.006*(1.-uv.y)*(1.+up);
if(hole) c*=1.-.6*exp(-max(0.,position.y-lo.y)/3.);
// Gas behind the face. It is dark enough for the smallest text on it.
c=mix(c,deck*.9+mix(hue,cold,.3*min(hue.g,hue.r))*(.17-.05*uv.y),face*(hole?0.:1.));
// What the tube throws on the glass beside it.
c+=airy*hue*strong*(page?.07:.15)*exp(-max(0.,-away)/(page?9.:5.));
c*=1.-down*(.25+.35*exp(-max(0.,position.y-lo.y-deep)/5.));
if(${is("pick")}) {
  // One of several: what you picked is a lamp in the hole.
  float inner=max(abs(uv.x-.5),abs(uv.y-.5))*size.x-.2*size.x;
  c+=light*face*(clamp(.5-inner/px,0.,1.)+.35*exp(-.4*max(0.,inner)));
}
// The tube itself. Off, it is glass that catches light at its lower edge.
vec3 off=glass*(row?1.:hole?.85+.6*uv.y:1.5);
if(lost) {
  float along=min(position.y-lo.y,hi.y-position.y)<min(position.x-lo.x,hi.x-position.x)?position.x-lo.x:position.y-lo.y;
  off=mix(deck*.5,neutral*.5,step(mod(along+4.,14.),8.));
}
vec3 core=mix(off,mix(hue,white,.5)*min(1.,.25+.85*strong),smoothstep(.02,.3,strong));
c+=hue*strong*.75*exp(-1.1*abs(d));
c=mix(c,core,framed&&strong<.02?0.:inTube);
if(high>.05) {
  // The front hangs in the light of the tube above it.
  float fall=clamp((position.y-hi.y)/max(1.,high),0.,1.);
  vec3 wall=deck*(.9-.5*fall)+hue*strong*.34*(1.-.7*fall)+hue*.1*face*(1.-fall);
  wall=mix(wall,glass*.55+hue*strong*.3,clamp((line.y+outer)/px+.5,0.,1.));
  c=mix(c,wall,(1.-top)*step(hi.y-round_,position.y));
}
// White is the brightest light there is, so less of it does, and what stays
// chosen is calmer than what is happening.
float shines=strong*air*(page?.75:1.)*mix(1.,.6-.28*face,pale)*(1.-smoothstep(${glsl(airRoom - 5)},${glsl(airRoom - 0.5)},outer));
shines=min(1.,shines)*(1.-cover);
return vec4((c*cover+hue*shines)/max(.001,cover+shines),opacity*(cover+shines));`;
