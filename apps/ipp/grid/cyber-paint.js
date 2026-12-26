import { glassColor } from "@ipp/react/gui-glass";
import { palette } from "../web/cyber-glass.mjs";
import { parts, size } from "../web/logo.mjs";

const corners = parts.flatMap((part) => part.corners);
const glsl = (n) => n.toFixed(1);
const rgb = (name) =>
  `vec3(${glassColor(palette[name])
    .slice(0, 3)
    .map((n) => n.toFixed(4))})`;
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
  block: 1,
  well: 2,
  tile: 3,
  slab: 4,
  cells: 5,
  diamond: 6,
  ring: 7,
  mark: 8,
  focus: 9,
  tab: 10,
  logo: 11,
  touch: 12,
  fill: 13,
});

// The interface is built from the tiles of the floor: dark faces, thin rims
// and light that shows what is going on. `color` is the light of a part and
// the paint values are its kind, the height of its front, how much it is lit
// and how far it has sunk, all of them after the transitions of its state.
//
// Profile holds a margin, the opacity and the kind of parts without paint
// values. The outset gives a block room for its front
// and its light. Lines stay at pixel scale on an oblique canvas and on the
// Shell's own.
export const cyberPaint = `
float kind=data.x>0.?data.x:p_profile.z;
if(kind==0.) return color;
if(kind==${glsl(kinds.logo)}) {${logo}
}
vec2 fp=max(vec2(.02),vec2(length(vec2(dFdx(position.x),dFdy(position.x))),length(vec2(dFdx(position.y),dFdy(position.y)))));
vec2 line=max(vec2(1.),fp);
vec2 uv=position/size;
vec3 light=color.rgb;
// Beyond 1, a block turns from dark and lit into the light itself.
float front=data.y, lit=min(data.z,1.), solid=clamp(data.z-1.,0.,1.), sunk=data.w;
const vec3 deck=${rgb("deck")}, neutral=${rgb("neutral")}, white=${rgb("text")};
if(kind==${glsl(kinds.ring)}) {
  // A ring: a clear tube between two lit edges.
  float stroke=clamp(.5+(1.25+edge)/max(.05,fwidth(edge)),0.,1.);
  return vec4(light*mix(.4,1.,stroke),color.a);
}
if(kind==${glsl(kinds.cells)}||kind==${glsl(kinds.fill)}) {
  // A run of small tiles. A fill lights them up one after the other, and the
  // one that it has reached is the brightest.
  float pitch=max(6.,size.y+2.), at=mod(position.x,pitch);
  float cover=clamp(at/fp.x+.5,0.,1.)*clamp((pitch-2.-at)/fp.x+.5,0.,1.);
  vec3 c=light*(.72+.2*(1.-uv.y));
  if(kind==${glsl(kinds.cells)}) return vec4(c,color.a*cover*mix(1.,uv.x*uv.x,sunk));
  float left=p_profile.y-(position.x-at);
  float lead=clamp(1.-abs(left/pitch-.5),0.,1.);
  return vec4(c+white*.35*lead,color.a*cover*clamp(left/pitch,0.,1.));
}
if(kind==${glsl(kinds.mark)}) {
  // Chart marks: a column of tiles in the color of its data.
  float at=mod(size.y-position.y,10.);
  float seam=size.y>14.&&size.x>5.?clamp((at-1.5)/fp.y+.5,0.,1.):1.;
  float stroke=clamp(.5+(1.+edge)/max(.05,fwidth(edge)),0.,1.);
  return vec4(light*mix(.34+.16*(1.-uv.y),.8,stroke),color.a*seam);
}
if(kind==${glsl(kinds.diamond)}) {
  // One of several: a tile on its corner, and a smaller one when chosen.
  vec2 p=abs(position-.5*size);
  float px=length(fp)*.7071;
  float d=(p.x+p.y-.56*size.x)*.7071;
  float cover=clamp(.5-d/px,0.,1.);
  float rim=clamp(.5+(1.25+d)/px,0.,1.);
  float core=clamp(.5-(p.x+p.y-.3*size.x)*.7071/px,0.,1.)*lit;
  vec3 c=mix(deck*.7,neutral*.12+light*(.1+.7*lit),rim);
  return vec4(mix(c,light,core),cover*color.a);
}
if(kind==${glsl(kinds.touch)}) {
  // The light of whatever is under the pointer, over the part it belongs to.
  float amount=clamp(p_profile.y,0.,1.);
  vec2 near=min(position,size-position);
  float inside=clamp(near.x/fp.x+.5,0.,1.)*clamp(near.y/fp.y+.5,0.,1.);
  vec2 lines=clamp((1.25*line-near)/fp+.5,0.,1.);
  float rim=max(lines.x,lines.y);
  float glow=.14-.06*uv.y+.09*exp(-min(near.x,near.y)/5.);
  return vec4(mix(light,white,.3*rim),color.a*amount*inside*mix(glow,.9,rim));
}
vec2 lo=vec2(p_profile.x), hi=size-p_profile.x;
if(kind==${glsl(kinds.focus)}) {
  // Around the control and its front, a little apart from both. IPP gives the
  // inside of a focus ring no color, so this one is white or the part's light.
  vec3 tone=mix(p_light.rgb,white,lit);
  vec2 near=min(position-lo+front,hi+vec2(front,2.*front)-position+vec2(0.,sunk));
  vec2 inside=clamp(near/fp+.5,0.,1.);
  vec2 hole=clamp((near-1.5*line)/fp+.5,0.,1.);
  return vec4(tone,inside.x*inside.y-hole.x*hole.y);
}
// The front face hangs below a block, so what stands on its top stays centred.
// Pressing a block lowers its top, not the ground it stands on.
float foot=hi.y+front;
bool raised=kind==${glsl(kinds.block)}||kind==${glsl(kinds.slab)};
if(raised) { lo.y+=sunk; hi.y+=sunk; } else foot=hi.y;
vec2 a=position-lo, b=hi-position;
float side=min(a.x,b.x), under=foot-position.y;
float cover=clamp(side/fp.x+.5,0.,1.)*clamp(min(a.y,under)/fp.y+.5,0.,1.);
vec4 edges=clamp((line.xyxy-vec4(a,b))/fp.xyxy+.5,0.,1.);
float opacity=color.a*p_profile.y;
vec3 c, rim;
if(kind==${glsl(kinds.well)}) {
  // A hole: its far wall is in the dark and light catches its near edge.
  float wall=clamp((front-a.y)/fp.y+.5,0.,1.);
  c=deck*(.42+.16*uv.y)+light*(.004+.05*lit);
  c=mix(c,deck*.2,wall*.8);
  rim=neutral*.06+light*(.05+.75*lit);
  c=mix(c,rim,max(edges.x,max(edges.z,edges.y)));
  c=mix(c,rim+neutral*.12*(1.-lit),edges.w);
  return vec4(c,opacity*cover);
}
if(kind==${glsl(kinds.slab)}) {
  // The calm surface that text and controls stand on, in one closed frame.
  c=deck*(.98-.2*uv.y)+light*(.004+.008*lit)*(1.-uv.y);
  // The trigger of an open list has no paint values. It is the lit part of
  // the sheet that it shares with the list.
  if(data.x==0.) c+=light*(.055-.02*uv.y);
  rim=neutral*.07+light*(.16+.6*lit);
  c=mix(c,rim,max(max(edges.x,edges.y),max(edges.z,edges.w)));
}else if(kind==${glsl(kinds.tab)}) {
  // The open tab stands on the rail and hides it.
  float top=clamp((2.*line.y-a.y)/fp.y+.5,0.,1.);
  c=deck*1.1+light*.05*(1.-uv.y);
  c=mix(c,neutral*.08+light*.16,max(edges.x,edges.z));
  c=mix(c,light,top);
  return vec4(c,opacity*cover);
}else{
  c=deck*1.5+neutral*.012*(1.-uv.y)+light*(.018+.135*lit)*(1.08-.16*uv.y);
  rim=neutral*(.075+.1*lit)+light*(.09+.62*lit);
  float stroke=max(max(edges.x,edges.y),max(edges.z,edges.w));
  if(kind==${glsl(kinds.tile)}) rim*=.35+.65*lit;
  c=mix(c,light*(1.-.12*uv.y),solid);
  rim=mix(rim,light+white*.3,solid);
  c=mix(c,rim,stroke);
}
if(raised&&front>0.) {
  // The front is in its own shadow. The crease above it catches the light.
  float down=clamp((position.y-hi.y)/max(1.,front),0.,1.);
  vec3 face=deck*(1.-.5*down)+light*(.02+.16*lit)*(1.-.45*down);
  face=mix(face,light*(.2-.06*down),solid);
  face=mix(face,rim*.55,max(edges.x,edges.z));
  face=mix(face,rim*.5,clamp((line.y-under)/fp.y+.5,0.,1.));
  c=mix(c,face,clamp(.5-b.y/fp.y,0.,1.));
  c=mix(c,rim*1.35+white*.05,clamp((line.y-b.y)/fp.y+.5,0.,1.)*clamp(b.y/fp.y+.5,0.,1.));
}
// A lit part throws a little light around itself.
vec2 away=max(vec2(0.),vec2(-side,-min(a.y,under)));
float halo=lit*lit*(.13-.08*solid)*exp(-length(away)/4.5)*(1.-cover);
return vec4(mix(light,c,cover),max(opacity*cover,color.a*halo));`;
