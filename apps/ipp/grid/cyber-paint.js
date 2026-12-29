import { strength } from "../web/language.mjs";
import { parts, size } from "../web/logo.mjs";
import { glsl, lightOf, rgb } from "./shade.js";

const corners = parts.flatMap((part) => part.corners);
// The AOS mark: how far each pixel is from the outline of the nearest part.
const logo = `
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
    float cover=clamp(.5-side*sqrt(nearest)/pixel,0.,1.);
    if(cover>result.a) result=vec4(part==${parts.findIndex((part) => part.name === "spark")}?p_light.rgb:p_tint.rgb,cover);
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
});
/** What the last value of `cells` says, added up. Its fraction is how new. */
export const cellFlags = Object.freeze({ running: 1, failed: 2, claimed: 4 });

const { steady, trace } = strength;
const is = (...names) =>
  names.map((name) => `kind==${glsl(kinds[name])}`).join("||");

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
if(${is("logo")}) {${logo}
}
vec2 fp=max(vec2(.02),vec2(length(vec2(dFdx(position.x),dFdy(position.x))),length(vec2(dFdx(position.y),dFdy(position.y)))));
vec2 line=max(vec2(1.),fp);
vec2 uv=position/size;
vec3 light=color.rgb;
const vec3 deck=${rgb("deck")}, glass=${lightOf("glass")}, neutral=${rgb("neutral")}, white=${rgb("text")}, you=${lightOf("you")};
if(${is("ring")}) {
  // A ring: a clear tube between two lit edges.
  float stroke=clamp(.5+(1.25+edge)/max(.05,fwidth(edge)),0.,1.);
  return vec4(light*mix(.4,1.,stroke),color.a);
}
if(${is("mark")}) {
  // Chart marks: a column of tiles in the color of its data.
  float at=mod(size.y-position.y,10.);
  float seam=size.y>14.&&size.x>5.?clamp((at-1.5)/fp.y+.5,0.,1.):1.;
  float stroke=clamp(.5+(1.+edge)/max(.05,fwidth(edge)),0.,1.);
  return vec4(light*mix(.34+.16*(1.-uv.y),.8,stroke),color.a*seam);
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
if(${is("cells", "run")}) {
  // The front row of a floor, seen flat. A finished step has a lit face, the
  // place of the next one is open, and one that failed is crossed out. All of
  // them stay in their row.
  bool steps=${is("cells")};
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
  if(i<0.||steps&&i>=count) return vec4(0.);
  float lit=clamp(at-i,0.,1.), next=min(floor(at+.02),count-1.);
  bool whole=steps&&total>.5&&done>total-.02&&!failed, here=steps&&i==next&&!whole;
  float left=position.x-i*pitch, right=pitch-space-left;
  // Nobody knows how many will follow, so their places get lost in the dark.
  if(steps&&total<.5) color.a*=clamp(1.-(i-next)/6.,0.,1.);
  // From the last step on they are one plate.
  if(whole) { left+=space*step(.5,i); right+=space*step(i,count-1.5); }
  float cover=clamp(left/fp.x+.5,0.,1.)*clamp(right/fp.x+.5,0.,1.)*clamp(position.y/fp.y+.5,0.,1.)*clamp((size.y-position.y)/fp.y+.5,0.,1.);
  vec4 edges=clamp((line.xxyy-vec4(left,right,position.y,size.y-position.y))/fp.xxyy+.5,0.,1.);
  if(whole) edges.xy*=vec2(i<.5,i>count-1.5);
  float rim=max(max(edges.x,edges.y),max(edges.z,edges.w));
  vec3 c=mix(deck*.6,glass*.8,rim);
  if(here&&running&&!failed) c=mix(c,light*${glsl(steady)}*seen,rim)+light*.03;
  float newest=here||i==next-1.?fresh:0.;
  c=mix(c,light*seen*mix(${glsl(steady)}*mix(.6,1.,rim),1.,newest),lit);
  if(whole) {
    // What only an agent claims is news for a moment. Nobody knows here when you
    // have looked.
    vec3 done=${lightOf("done")}*seen;
    c=mix(light*seen*.26,flags>3.5?mix(glass*.8,done,fresh):done*mix(${glsl(steady)},1.,fresh),rim);
  }
  if(failed&&here) {
    vec2 cell=vec2(left+right,size.y);
    float across=abs((size.y-position.y)*cell.x-left*cell.y)/length(cell);
    rim=max(rim,clamp((.5*line.y-across)/fp.y+.5,0.,1.));
    c=${lightOf("failed")}*seen*mix(.14,1.,rim)*mix(1.,${glsl(1.2)},fresh);
  }
  return vec4(c,color.a*cover);
}
float front=data.y, on=clamp(data.z,0.,1.), face=clamp(data.z-1.,0.,1.);
float up=max(0.,-data.w), down=clamp(data.w,0.,1.1);
// What the hand does shows in your light, unless a rim already says more.
float hand=min(1.,up+down)*(1.-min(1.,on/${glsl(trace)}));
vec2 lo=vec2(p_profile.x), hi=size-p_profile.x;
bool control=kind<${glsl(kinds.well)}, row=${is("tile", "option")}, lost=(control||${is("well")})&&p_profile.w>.5;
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
  c+=light*.01*on*(1.-face);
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
