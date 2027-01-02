import { blinks, springs, strength } from "../web/language.mjs";
import { leadEdge, leadTail } from "../web/lead.mjs";
import { parts, size } from "../web/logo.mjs";
import { glsl, lightOf, rgb } from "./shade.ts";

const corners = parts.flatMap((part) => part.corners);
// The AOS mark: how far each pixel is from the outline of the nearest part.
// `air` is what is drawn around it, if anything.
export const logoPaint = (air = "") => `
  const int counts[4]=int[4](${parts.map((part) => part.corners.length)});
  const vec2 corners[${corners.length}]=vec2[${corners.length}](${corners.map(([x, y]) => `vec2(${glsl(x)},${glsl(y)})`)});
  vec2 p=position*${glsl(size.width)}/size.x;
  p.y-=.5*(size.y*${glsl(size.width)}/size.x-${glsl(size.height)});
  float pixel=max(.001,.5*(length(vec2(dFdx(p.x),dFdy(p.x)))+length(vec2(dFdx(p.y),dFdy(p.y)))));
  vec4 result=vec4(p_tint.rgb,0.);
  int first=0;
  for(int part=0;part<4;part++) {
    int count=counts[part];
    float nearest=1e6,side=1.;
    for(int i=0;i<count;i++) {
      vec2 a=corners[first+i],b=corners[first+(i+count-1)%count];
      vec2 e=b-a,w=p-a,q=w-e*clamp(dot(w,e)/dot(e,e),0.,1.);
      nearest=min(nearest,dot(q,q));
      bvec3 crossing=bvec3(p.y>=a.y,p.y<b.y,e.x*w.y>e.y*w.x);
      if(all(crossing)||all(not(crossing))) side=-side;
    }
    first+=count;
    float d=side*sqrt(nearest), cover=clamp(.5-d/pixel,0.,1.);
    vec3 own=calm*(part==${parts.findIndex((part) => part.name === "spark")}?p_light.rgb:p_tint.rgb);
    if(cover>result.a) result=vec4(own,cover);${air}
  }
  return result;`;

/** What a part is made of. A part names its kind in the first paint value. */
export const kinds = Object.freeze({
  /** What can be pressed: with a front, the main one, a row, and one that only
   * shows when it has something to say. */
  block: 1,
  main: 2,
  tile: 3,
  option: 4,
  /** A field, a page, and one of several to pick. */
  well: 5,
  slab: 6,
  pick: 7,
  /** Steps, and a plain run of the same cells. */
  cells: 8,
  run: 9,
  ring: 10,
  mark: 11,
  /** The line around what has the focus, in its place and on its way. */
  focus: 12,
  line: 13,
  logo: 14,
  /** A light on its way between the World and the Shell. */
  lead: 15,
});
export type Kind = keyof typeof kinds;
/** What the last value of `cells` says, added up. Its fraction is how new. */
export const cellFlags = Object.freeze({ running: 1, failed: 2, claimed: 4 });

const { steady, trace } = strength;
/** Whether a part is one of these, in a paint. */
export const is = (...names: Kind[]) =>
  names.map((name) => `kind==${glsl(kinds[name])}`).join("||");

/**
 * How far a place is from the way of a light between the World and the Shell, and
 * how bright the light is there. Its ends are in "light", and the first value of
 * the profile says how far it has come.
 */
export const leadPaint = `  const float top=${glsl(leadEdge)}, tail=${glsl(leadTail)};
  vec2 a=p_light.xy, b=p_light.zw;
  float low=min(a.x,b.x), high=max(a.x,b.x), up=max(0.,a.y-top);
  vec3 at=vec3(clamp(position.y,top,max(top,a.y)),clamp(position.x,low,high),clamp(position.y,top,max(top,b.y)));
  vec3 off=vec3(length(position-vec2(a.x,at.x)),length(position-vec2(at.y,top)),length(position-vec2(b.x,at.z)));
  float d=min(off.x,min(off.y,off.z));
  float along=d==off.x?max(0.,a.y-at.x):d==off.y?up+abs(at.y-a.x):up+high-low+at.z-top;
  float behind=p_profile.x-along, run=step(0.,behind)*max(0.,1.-behind/tail);
  if(d>18.||run<=0.) return vec4(0.);
  run*=run;
`;

// Where a pixel is in a row of cells, and what that cell has to say. `beside`
// is what happens to a pixel left or right of all of them.
// The light of what is new, after so many seconds on `springs.cool`.
const cooled = (seconds: number) => {
  const way = 2 * Math.PI * springs.cool.frequency * seconds;
  return 0.99 * (1 + way) * Math.exp(-way);
};
/** Whether something is out while it blinks, by how new its light says it is. */
const blinksOf = (fresh: string) =>
  blinks
    .map(
      ([from, to]) =>
        `step(${glsl(cooled(to))},${fresh})*step(${fresh},${glsl(cooled(from))})`,
    )
    .join("+");
export const cellsPaint = (beside: string) => `  bool steps=${is("cells")};
  float done=data.y, total=steps?data.z:0., flags=steps?floor(data.w+.002):0., fresh=steps?max(0.,data.w-flags):0.;
  bool running=mod(flags,2.)>.5, failed=mod(flags,4.)>1.5;
  float seen=flags>3.5?${glsl(steady)}:1.;
  const float space=2.;
  // A cell for each step. For a share of 1, or too many steps, they are square
  // and as many are lit as it takes. If nobody knows how many there will be,
  // the oldest make room.
  float square=max(6.,size.y+space), fit=max(1.,floor((size.x+space)/square+.001));
  bool each=total>1.5&&total<=fit;
  float count=each?total:fit, pitch=steps?(size.x+space)/count:square;
  float at=!steps?(data.z>0.?1e6:0.):total>.5?done*count/total:min(done,count-1.);
  float i=floor(position.x/pitch);
  // Empty places end with the last whole one.
  if(i<0.||steps&&i>=count||!steps&&data.z<=0.&&(i+1.)*pitch-space>size.x+.5) ${beside};
  float left=position.x-i*pitch, right=pitch-space-left;
  // A lamp is never cut. One that is only meant in part is as much dimmer.
  float lit=!steps&&data.z>0.?clamp((size.x-i*pitch)/(pitch-space),0.,1.):clamp(at-i,0.,1.), next=min(floor(at+.02),count-1.);
  bool whole=steps&&total>.5&&done>total-.02&&!failed, here=steps&&i==next&&!whole;
  // A share is a row of lamps behind one glass, so the last ones are the
  // brightest, and some of their light gets into those that are off.
  float last=steps?at:data.z>0.?(size.x+space)/pitch:-1e6;
  float level=each||whole?1.:mix(.74,1.,exp(-.4*max(0.,last-1.-i)));
  float leak=each||whole||!steps?0.:(1.-lit)*min(1.,at)*exp(-1.1*max(0.,i-at));
  // Nobody knows how many will follow, so their places get lost in the dark.
  if(steps&&total<.5) color.a*=clamp(1.-(i-next)/6.,0.,1.);
  // From the last step on they are one plate.
  if(whole) { left+=space*step(.5,i); right+=space*step(i,count-1.5); }
  float cover=clamp(left/fp.x+.5,0.,1.)*clamp(right/fp.x+.5,0.,1.)*clamp(position.y/fp.y+.5,0.,1.)*clamp((size.y-position.y)/fp.y+.5,0.,1.);
  vec4 edges=clamp((line.xxyy-vec4(left,right,position.y,size.y-position.y))/fp.xxyy+.5,0.,1.);
  if(whole) edges.xy*=vec2(i<.5,i>count-1.5);
  // What is finished has a broad frame.
  if(whole) edges=max(edges,clamp((2.*line.xxyy-vec4(i<.5?left:1e3,i>count-1.5?right:1e3,position.y,size.y-position.y))/fp.xxyy+.5,0.,1.));
  float rim=max(max(edges.x,edges.y),max(edges.z,edges.w));
  // What has just failed goes out twice and then stays still. Its light cools on
  // a spring, which says how long ago that was.
  float struck=1.-.88*(${blinksOf("fresh")});
`;

/**
 * A bar of a chart: lamps on each other behind one glass, like the meter of an
 * old amplifier. With a first value it is a meter as high as its scale, which
 * says 1 more than what it shows. Its highest lamp has the second value, also 1
 * more, and is never above the third one. Without a first value the bar ends at
 * its own.
 */
export const lampsPaint = `
  const float between=2.;
  bool meter=data.y>.5;
  float high=size.y-position.y, one=meter&&size.x<9.?5.:7., rows=max(1.,floor((size.y+between)/one)), pitch=meter?(size.y+between)/rows:7.;
  float row=clamp(floor(high/pitch),0.,meter?rows-1.:1e4), tall=pitch-between;
  float at=meter?clamp(data.y-1.,0.,1.)*rows:size.y/pitch;
  float lit=meter?clamp(at-row,0.,1.):clamp((size.y-row*pitch)/tall,0.,1.);
  float level=mix(.66,1.,exp(-.4*max(0.,at-1.-row)));
  float leak=meter?(1.-lit)*min(1.,at)*exp(-1.1*max(0.,row-at)):0.;
  // The highest one stays on for a moment when the value falls.
  float peak=clamp(min(data.z-1.,data.w),0.,1.)*rows;
  if(meter&&peak>at+.5&&row==floor(peak-.02)) { lit=max(lit,.85); level=1.; }
  float low=high-row*pitch;
  float lamp=clamp(min(low,tall-low)/fp.y+.5,0.,1.)*clamp(min(position.x,size.x-position.x)/fp.x+.5,0.,1.);
  float beside=max(max(-position.x,position.x-size.x),0.);
  vec2 from=vec2(2.*uv.x-1.,2.*low/tall-1.);
  float hot=exp(-dot(from*from,vec2(.9,.7)));
`;

/**
 * The last value of a profile also carries how the user has set the light. So a
 * paint starts with this: whether nobody knows what became of a press, whether
 * the beacon is on, and how much glow there is.
 */
export const lookPaint = `
float told=p_profile.w, hush=step(1.95,told);
told-=2.*hush;
bool unknown=told>.95;
float airy=1.-fract(told)/.9, calm=1.-.66*hush;`;

// The interface is built from the tiles of the floor: dark faces and thin rims.
// Light says what is going on, as docs/architecture/visual-language.md has it.
// `color` is that light. The paint values are the kind of a part, the height of
// its front, its light and its place, after the transitions of its state:
//
// - light   0 is none, up to 1 lights the rim, and from there to 2 the face
// - place   -1 is raised toward the pointer, 0 at rest and 1 down in its hole
//
// The top of a part never leaves its rectangle. How high it stands shows in its
// front below, and how deep it lies in the wall of the hole above. So what is
// written on it stays where it is, and nothing here can tilt or shift.
//
// Profile holds a margin, the opacity, the kind of parts without paint values,
// and 1 for a control if nobody knows what became of the press on it.
// Lines stay at pixel scale on an oblique canvas and on the Shell's own.
export const cyberPaint = `
float kind=data.x>0.?data.x:p_profile.z;
if(kind==0.) return color;
${lookPaint}
if(${is("logo")}) {${logoPaint()}
}
vec2 fp=max(vec2(.02),vec2(length(vec2(dFdx(position.x),dFdy(position.x))),length(vec2(dFdx(position.y),dFdy(position.y)))));
vec2 line=max(vec2(1.),fp);
vec2 uv=position/size;
vec3 light=color.rgb;
const vec3 you=${lightOf("you")};
vec3 deck=${rgb("deck")}*mix(1.,.7,hush), glass=${lightOf("glass")}*calm, neutral=${rgb("neutral")}*calm, white=${rgb("text")};
if(${is("ring")}) {
  // A ring: a clear tube between two lit edges.
  float stroke=clamp(.5+(1.25+edge)/max(.05,fwidth(edge)),0.,1.);
  return vec4(light*mix(.4,1.,stroke),color.a);
}
if(${is("mark")}) {
  // Chart marks. What is large enough is a column of lamps in the color of its
  // data, and everything else one light.
  // A bar without a scale has nothing around it.
  if(data.y<.5&&any(greaterThan(abs(uv-.5),vec2(.5)))) return vec4(0.);
  if(data.y<.5&&(size.y<=14.||size.x<=5.)) {
    float stroke=clamp(.5+(1.+edge)/max(.05,fwidth(edge)),0.,1.);
    return vec4(light*mix(.34+.16*(1.-uv.y),.8,stroke),color.a);
  }
${lampsPaint}
  vec3 c=mix(deck*.7+glass*.12+light*.008,light*level*mix(.5,.78,hot),lit)+light*.16*leak*hot;
  return vec4(mix(deck*.45+light*.05*lit,c,lamp),color.a*(meter?clamp(.5-beside/fp.x,0.,1.):max(lamp,.25*lit)));
}
if(${is("focus", "line")}) {
  // One line of your light, a little apart from the control and its front. On
  // its way it covers the whole page and has its rectangle in "light". Beside
  // the edge of the page it goes inside, so that no side of it is cut off.
  vec2 from=vec2(0.), to=size+vec2(0.,data.y);
  if(${is("line")}) { from=max(p_light.xy,vec2(6.)); to=min(p_light.zw,size-6.); }
  vec2 q=abs(position-.5*(from+to))-.5*(to-from)-4.;
  float d=abs(max(q.x,q.y)), px=max(fp.x,fp.y), wide=max(1.1,.75*px);
  if(d>12.) return vec4(0.);
  float core=1.-smoothstep(wide-.6*px,wide+.6*px,d);
  float near=d/(3.*wide);
  return vec4(mix(you,white,.25*core),color.a*min(1.,core+.3*exp(-near*near)));
}
if(${is("lead")}) {
${leadPaint}  float px=max(fp.x,fp.y), core=1.-smoothstep(1.4-.6*px,1.4+.6*px,d), near=d/4.5;
  return vec4(mix(light,white,.3*core*run),color.a*run*min(1.,core+.3*exp(-near*near)));
}
if(${is("cells", "run")}) {
  // The front row of a floor, seen flat. A finished step has a lit face, the
  // place of the next one is open, and one that failed is crossed out. All of
  // them stay in their row.
${cellsPaint("return vec4(0.)")}  vec3 c=mix(deck*.6,glass*.8,rim);
  if(here&&running&&!failed) c=mix(c,light*${glsl(steady)}*seen,rim)+light*.03;
  float newest=here||i==next-1.?fresh:0.;
  c+=light*seen*(.006+.2*leak)*(1.-rim);
  c=mix(c,light*seen*level*mix(${glsl(steady)}*mix(.6,1.,rim),1.,newest),lit);
  if(whole) {
    // What only an agent claims is news for a moment. Nobody knows here when you
    // have looked.
    vec3 done=${lightOf("done")}*seen*calm;
    c=mix(done*.2,flags>3.5?mix(glass*.8,done,fresh):done*mix(${glsl(steady)},1.,fresh),rim);
  }
  if(failed&&here) {
    rim=max(rim,clamp((.75*line.y-abs(position.y-.5*size.y))/fp.y+.5,0.,1.))*struck;
    c=${lightOf("failed")}*seen*mix(.14*struck,1.,rim)*mix(1.,${glsl(1.2)},fresh);
  }
  return vec4(c,color.a*cover);
}
float front=data.y, on=clamp(data.z,0.,1.), face=clamp(data.z-1.,0.,1.)*(1.-.75*hush);
float up=max(0.,-data.w), down=clamp(data.w,0.,1.1);
// What the hand does shows in your light, unless a rim already says more.
float hand=min(1.,up+down)*(1.-min(1.,on/${glsl(trace)}));
vec2 lo=vec2(p_profile.x), hi=size-p_profile.x;
bool control=kind<${glsl(kinds.well)}, row=${is("tile", "option")}, lost=(control||${is("well")})&&unknown;
// A block first loses its front and then lies in the page. A row has no front.
float high=control?front*max(0.,1.-2.*down)+2.*up:0.;
float deep=control?3.*(row?down:clamp(2.*down-1.,0.,1.1)):0.;
float foot=hi.y+high;
vec2 a=position-lo, b=hi-position;
float side=min(a.x,b.x), under=foot-position.y;
float cover=clamp(side/fp.x+.5,0.,1.)*clamp(min(a.y,under)/fp.y+.5,0.,1.);
vec4 edges=clamp((line.xyxy-vec4(a,b))/fp.xyxy+.5,0.,1.);
float stroke=max(max(edges.x,edges.y),max(edges.z,edges.w));
float opacity=color.a*p_profile.y;
// Nobody knows what became of it: its outline is in pieces.
float way=min(a.y,b.y)<min(a.x,b.x)?a.x:a.y;
vec3 pieces=mix(deck*.5,neutral*.5,step(mod(way+4.,14.),8.));
vec3 c, rim;
if(${is("well", "pick")}) {
  // A hole: its far wall is in the dark and light catches its near edge.
  float wall=clamp((front-a.y)/fp.y+.5,0.,1.);
  c=deck*(.42+.16*uv.y);
  c=mix(c,deck*.2,wall*.8);
  rim=mix(mix(glass*.9,you,hand),light,on);
  if(lost) { rim=pieces; hand=1.; }
  if(${is("pick")}) {
    // One of several: what you picked is a lit tile in the hole.
    vec2 inner=min(a,b)-.27*size;
    c=mix(c,light,face*clamp(inner.x/fp.x+.5,0.,1.)*clamp(inner.y/fp.y+.5,0.,1.));
  }
  c=mix(c,rim,max(edges.x,max(edges.z,edges.y)));
  c=mix(c,rim+neutral*.1*(1.-max(on,hand)),edges.w);
  return vec4(c,opacity*cover);
}
if(${is("slab")}) {
  // The calm surface that text and controls stand on, in one closed frame.
  c=deck*(.98-.2*uv.y);
  // The trigger of an open list has no paint values. It is the lit part of
  // the sheet that it shares with the list.
  if(data.x==0.) c+=light*(.055-.02*uv.y);
  rim=mix(glass*1.15,light,on);
}else{
  c=deck*(front>0.||row?1.5:1.15)+neutral*.012*(1.-uv.y)+you*.012*up;
  // The face is dark enough for the smallest grey text on it.
  c=mix(c,deck+light*(.125-.025*uv.y),face);
  // A row that is done or failed says so on its rim only, like a block.
  c+=mix(you*min(1.,down)*hand,light,on)*.01*(1.-face);
  rim=${is("main")}?neutral*.42:glass*(front>0.?1.35:row?.9:.7);
  rim=mix(mix(rim,you,hand),light,on)+white*.14*face*min(1.,up);
  // It lies in the shadow of its hole.
  c*=1.-down*(.3+.35*exp(-max(0.,a.y-deep)/5.));
  c=mix(c,deck*.12,clamp((deep-a.y)/fp.y+.5,0.,1.)*step(.05,deep));
  if(lost) rim=pieces;
}
c=mix(c,rim,stroke);
if(front+high>0.) {
  // The front is in its own shadow. The crease above it catches the light.
  float fall=clamp((position.y-hi.y)/max(1.,high),0.,1.);
  vec3 wall=deck*(1.-.5*fall)+light*.12*face*(1.-.45*fall);
  wall=mix(wall,rim*.55,max(edges.x,edges.z));
  wall=mix(wall,rim*.5,clamp((line.y-under)/fp.y+.5,0.,1.));
  c=mix(c,wall,clamp(.5-b.y/fp.y,0.,1.)*step(.05,high));
}
// What is only an option is there while something can be said about it.
if(${is("option")}) opacity*=min(1.,on+up+down);
return vec4(c,opacity*cover);`;
