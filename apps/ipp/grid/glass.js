import { ink } from "./cyber-glass.jsx";

// IPP supplies a normalized clock. All shader timings use real seconds.
export const idleSeconds = 128;

export function rgb(role) {
  return `vec3(${ink[role]
    .slice(0, 3)
    .map((n) => n.toFixed(8))
    .join(",")})`;
}
// IPP blends in linear color. All lines are filtered in screen pixels so the
// same geometry reads as glass from the overview down to a single port.
// Only decals need a depth bias. Keep the world positions on the grid.
export const vertex = `void materialVertex() {
  vec3 vertex=a_position;
  // Extend only the light falloff outside the snapped window bounds.
  if(p_form==4.) vertex.xy+=.32*sign(vertex.xy);
  // A fixed diagonal ribbon collapses at -45 degrees and is back-facing
  // beyond that. Rotate only the free vertical spans about the snapped
  // centreline using camera right, including during camera flights.
  bool drop=p_form>5.5 && a_color.y>0. && a_color.y<1.;
  if(drop) {
    vec2 right=normalize(vec2(u_mvp[0].x,u_mvp[2].x));
    vertex.xz+=(.5-a_color.y)*(right-vec2(1.,-1.));
  }
  gl_Position = u_mvp*vec4(vertex,1.);
  v_position = (u_model*vec4(a_position,1.)).xyz;
  v_color = a_color;
  // Orthographic depth gradient = the local direction into the scene.
  v_normal=normalize(vec3(u_mvp[0].z,u_mvp[1].z,u_mvp[2].z));
  v_uv=a_position.xz;
  v_weight=a_position.y;
  // Instanced unit blocks use scaled transforms. Restore local metres
  // and the unscaled camera direction for the hologram ray.
  if(p_form==3.5) {
    v_uv*=p_dimensions.xz;
    v_weight*=p_dimensions.y;
    v_normal=normalize(v_normal/p_dimensions);
  }
  if(p_form>5.5) {
    // Rust packs U and cumulative path distance together. Split BEFORE
    // interpolation so even a vertical drop carries the same light.
    v_color.x=step(.5,a_color.x);
    if(drop) v_color.y=step(.5,a_color.y);
    v_position.x=10.*(a_color.x-.5*v_color.x-.2);
  }
  // Floor traces need a little more separation at grazing camera angles.
  if (p_form>2.5 && p_form<3.) gl_Position.z-=.00004*gl_Position.w;
  if (p_form>=4.) gl_Position.z -= (p_form<5.5?.000025:.00012)*gl_Position.w;
}`;
export const glass = `
const float idleSeconds=${idleSeconds.toFixed(1)};
const float signalSeconds=4.;
float spot(float distance, float radius) {
  float d=distance/radius;
  return exp(-d*d);
}
float band(float distance, float halfWidth, float px) {
  return 1.-smoothstep(max(0.,halfWidth-px*.55),halfWidth+px*.55,abs(distance));
}
// Measure each coordinate along its screen-space normal. Using fwidth here
// widens the stroke at 45 degrees. Differentiate before wrapping tile UVs.
vec2 pixelSpan(vec2 p) {
  vec2 dx=dFdx(p),dy=dFdy(p);
  return max(vec2(.00001),sqrt(dx*dx+dy*dy));
}
vec2 tileLines(vec2 p) {
  vec2 span=pixelSpan(p);
  vec2 distance=abs(p-floor(p+.5))/span;
  // Retire lines before adjacent cells become indistinguishable edge-on.
  return max(vec2(0.),1.-distance)*(1.-smoothstep(vec2(.18),vec2(.5),span));
}
float hash(vec2 p) {
  return fract(52.982 * fract(dot(p,vec2(.06711056,.00583715))));
}
// Each wire has its own phase and integer number of launches per loop.
// Vary the wait every time, leaving room for the entire signal to clear.
// Return normalized age and a stable trip index, even across clock wrap.
vec2 signalTiming(float phase, float count) {
  float clock=p_idle*count+phase;
  float trip=mod(floor(clock),count);
  float period=idleSeconds/count;
  float jitter=hash(vec2(phase*83.+trip*.73,trip*(trip+phase*71.)));
  float age=fract(clock)*period-jitter*(period-signalSeconds);
  return vec2(age/signalSeconds,trip);
}
// Keep the packet moving throughout the trip, with a burst of speed
// in the middle. Both position and velocity are continuous.
float signalTravel(float progress) {
  float t=clamp(progress,0.,1.);
  return mix(t,smoothstep(.25,.75,t),.5);
}
// Cut notches in the moving trail. Merge them at a distance to keep
// the thin wires readable when a gap would occupy less than a pixel.
float packetMask(float cell, float px) {
  float d=abs(fract(cell+.5)-.5);
  return 1.-.72*band(d,.085,max(px,.01))*(1.-smoothstep(.16,.36,px));
}
// Both ports sample the same trip. Interaction brightens traffic in
// flight without launching a synchronized burst across all connections.
vec2 traceSignal(float along, float energy) {
  float age=signalTiming(p_delay,21.+floor(5.*p_delay)).x;
  const float cells=12., tail=4.;
  float position=along*cells;
  float px=fwidth(position);
  if(age<=0. || age>=1.) return vec2(0.);
  float front=mix(-.75,cells+tail,signalTravel(age));
  float behind=front-position;
  float head=spot(behind,.25);
  float trail=clamp(1.-behind/tail,0.,1.)*smoothstep(-.25,0.,behind);
  trail*=packetMask(behind+.5,px);
  return min(vec2(1.),vec2(.68*trail+.52*head,head)*(1.+.48*energy));
}
const float glowRadius=.22;
// A single moving light flattens into a smaller, dimmer pool on contact.
// Evaluate the point against the actual ray, including through the cap.
vec2 wireDot(vec2 offset, float dy, vec2 dir, float vy, float exitT,
             float contact, float width, bool support) {
  float stretch=mix(1.,3.5,contact);
  vec3 center=vec3(offset,dy*stretch);
  vec3 ray=vec3(dir,vy*stretch);
  float t=clamp(dot(center,ray)/dot(ray,ray),0.,exitT);
  float r=length(center-t*ray);
  if(r>=glowRadius) return vec2(0.);
  float core=max(.024,width);
  vec2 bead=vec2(.85,.94)*spot(r,core)*(.024/core)+vec2(.24,.18)*spot(r,.065);
  vec2 pool=vec2(.28,.11)*(spot(r,.064)+.38*spot(r,.134));
  vec2 light=mix(bead,pool,contact);
  float gain=support?mix(.62,.44,contact):1.;
  return gain*light*(1.-smoothstep(.15,glowRadius,r));
}
// Walk the fixed wires along the dominant horizontal ray axis.
// Only the light moves.
vec2 hologram(float energy, float pixel, bool support) {
  vec3 size=p_dimensions;
  vec3 p=vec3(v_uv.x,v_weight,v_uv.y);
  // Shelf meshes start at the foot. The side UV covers only the gap,
  // whereas the mesh bounds include the solid deck above it.
  if(support) size.y=max(.25,p.y/max(v_color.y,.00001));
  else p+=size*.5;
  // The view always looks down, including on backends with reversed depth.
  vec3 ray=v_normal.y>0.?-v_normal:v_normal;
  vec3 toWall=mix(p,size-p,step(vec3(0.),ray))/max(abs(ray),vec3(.00001));
  float exitT=max(0.,min(toWall.x,min(toWall.y,toWall.z)));
  bool across=abs(ray.x)>abs(ray.z);
  vec2 origin=across?p.zx:p.xz;
  vec2 dir=across?ray.zx:ray.xz;
  vec2 span=across?size.zx:size.xz;
  vec2 sum=vec2(0.);
  float width=max(.009,pixel*.55);
  float invLength=1./max(dot(dir,dir),.000001);
  // Cover the finite ray plus the entire halo and each wire's jitter.
  // Fade the distant tail before reaching the 16-row traversal bound.
  float stepSize=support?.5:.25;
  float jitter=support?.09:.055;
  float padding=glowRadius+jitter;
  const int rowLimit=16;
  float farDepth=float(rowLimit)*stepSize-2.*padding;
  vec2 end=origin+dir*min(exitT,farDepth/max(.00001,abs(dir.y)));
  vec2 first=max(vec2(0.),ceil((min(origin,end)-padding)/stepSize-.5));
  vec2 last=min(span/stepSize-1.,floor((max(origin,end)+padding)/stepSize-.5));

  // At each row, project the halo radius and the jitter of both axes
  // onto X. The dominant axis choice keeps |slope| <= 1, so at most
  // two shelf wires or four column wires can contribute per row.
  float slope=abs(dir.y)>.00001?dir.x/dir.y:0.;
  float reachX=glowRadius*length(vec2(1.,slope))+jitter*(1.+abs(slope));
  float maxLength=min(size.y*.34,1.8);
  vec2 anchor=floor(v_position.xz-p.xz+.5);
  for(int i=0;i<rowLimit;++i){
    float iy=first.y+float(i);
    if(iy>last.y) break;
    float row=(iy+.5)*stepSize;
    float crossing=origin.x+(row-origin.y)*slope;
    float left=max(first.x,ceil((crossing-reachX)/stepSize-.5));
    float right=min(last.x,floor((crossing+reachX)/stepSize-.5));
    for(int j=0;j<4;++j){
      float ix=left+float(j);
      if(ix>right) break;
      float col=(ix+.5)*stepSize;
      vec2 cell=across?vec2(row,col):vec2(col,row);
      vec2 seed=cell+anchor;
      float n=hash(seed), m=hash(seed.yx+4.7);
      vec2 offset=vec2(col,row)-origin;
      // Vary the light within the snapped volume independently of tile seams.
      offset+=2.*jitter*((across?vec2(m,n):vec2(n,m))-.5);
      // Measure distance to a finite ray, including near-vertical plan views.
      float t=clamp(dot(offset,dir)*invLength,0.,exitT);
      float d=length(offset-dir*t);
      if(d>=glowRadius) continue;
      float y=clamp(p.y+ray.y*t,0.,size.y);
      float delay=fract(31.37*n*m+3.19*n+5.73*m);
      float rate=fract(17.31*n+43.17*m+8.23*n*m);
      float count=support?5.+floor(6.*rate):16.+floor(8.*rate);
      vec2 timing=signalTiming(delay,count);
      if(timing.x<=0. || timing.x>=1.) continue;
      float lengthSeed=hash(vec2(rate*37.+timing.y,delay*(timing.y+19.)));
      float spanY=maxLength*mix(.36,1.,lengthSeed);
      // Include the tail in the trip. The dot leaves the foot once
      // the line is fully out and meets its tip at the upper face.
      float progress=mix(timing.x,signalTravel(timing.x),.4);
      float head=(size.y+spanY)*progress;
      float tail=head-spanY;
      float along=signalTravel(tail/(size.y-spanY));
      float dotY=clamp(tail+spanY*along,0.,size.y);
      float contact=1.-smoothstep(0.,min(.19,spanY*.5),min(dotY,size.y-dotY));
      float fill=clamp(min(head,size.y-tail)/spanY,0.,1.);
      float brightness=.54+.48*hash(vec2(delay*47.,timing.y+rate*11.));
      // Interaction energizes the existing signal without changing its speed.
      brightness*=1.+.48*energy*spot(signalTravel(p_pulse)-.2-.6*delay,.20);
      float core=spot(d,width)*min(1.,.017/width);
      float halo=.12*spot(d,.041)+.027*spot(d,.105);
      float gain=(support?1.22:1.75)*(.42+.58*m)*exp(-t*(support?1.05:.39));
      gain*=1.-smoothstep(farDepth-stepSize,farDepth,t*abs(dir.y));
      // Keep the halo continuous behind the segmented core.
      float distance=min(min(head,size.y)-y,y-max(tail,0.));
      float line=smoothstep(-width,min(.065,spanY*.11),distance);
      line*=.48+.38*spot((y-dotY)/spanY,.46);
      float pitch=spanY/clamp(floor(spanY*4.+.5),2.,6.);
      float mask=packetMask((head-y)/pitch,pixel/pitch);
      vec2 emission=vec2(1.,.04)*(core*mask+halo)*line*smoothstep(0.,.12,fill);
      float glint=1.+.16*spot(along-(.25+.5*rate),.09);
      emission+=fill*glint*wireDot(offset,dotY-p.y,dir,ray.y,exitT,contact,width,support);
      emission*=1.-smoothstep(.18,glowRadius,d);
      sum+=gain*brightness*emission;
    }
  }
  return sum;
}
vec4 materialFragment() {
  vec2 uv=v_color.xy;
  vec2 q=uv-.5;
  vec2 fp=pixelSpan(uv);
  vec2 gap=.5-abs(q);
  vec3 ice=${rgb("accent")};

  float k=p_form;
  float face=floor(v_color.z*8.+.5);
  vec3 tint=p_tint;
  vec3 pos=v_position;
  vec3 white=mix(tint,${rgb("text")},.57);
  if(k<.5) {
    vec2 g=pos.xz;
    vec2 cell=floor(g+.5);
    float distance=length(g*vec2(.78,1.));
    float pool=spot(distance,21.);
    vec3 floorColor=${rgb("ground")}*.66+${rgb("deck")}*.31*pool;
    vec2 major=1.-step(vec2(.5),mod(cell,4.));
    vec2 lit=tileLines(g)*(.4+major*.63);
    float sweep=.5+.5*cos(6.2831853*p_idle*15.-.31*g.x-.23*g.y);
    vec3 grid=${rgb("line")}*.46*max(lit.x,lit.y);
    floorColor+=grid*(.12+.66*pool)*(.68+.32*sweep);
    return vec4(floorColor,1.);
  }
  float phase=p_idle*idleSeconds/6.4*6.2831853;
  float pulse=clamp((p_pulse-.24*p_delay)/.76,0.,1.);
  float energy=smoothstep(0.,.07,pulse)*(1.-smoothstep(.88,1.,pulse));
  if(k>2.5 && k<3.) {
    // All light receivers have a one-cell margin around their source.
    vec2 p=q*p_dimensions.xz;
    vec2 inset=abs(p)-(p_dimensions.xz*.5-1.);
    float outside=length(max(inset,vec2(0.)));
    float fade=1.-smoothstep(.72,1.,outside);
    if(k==2.625) {
      // Occlusion beneath the elevated deck, fading into the lower grid.
      return vec4(${rgb("veil")}*.2,fade*.75*spot(outside,.52));
    }
    if(k==2.875) {
      // A soft contact wash anchors the window to its shelf.
      return vec4(tint,fade*.065*spot(outside,.27));
    }
    float contact=.19*spot(outside,.14)+.46*spot(outside,.048);
    return vec4(tint,fade*contact);
  }
  if(k>5.5) {
    float end=max(0.,.5-.5*gap.x/max(v_color.z,.000001));
    float d=length(vec2(end,q.y));
    vec2 signal=traceSignal(clamp(pos.x,0.,1.),energy);
    float core=band(d,.02,max(.014,fp.y*1.25));
    float bloom=spot(d,.052)*.58+spot(d,.126)*.19+spot(d,.245)*.047;
    float head=signal.y*spot(d,.105);
    float lit=signal.x;
    vec3 beam=mix(tint,white,min(1.,core*.73*lit+.8*head));
    beam=mix(beam,vec3(1.),head*.84);
    // A very fine unlit conductor keeps the topology legible between signals.
    float alpha=.36*core+.075*bloom+lit*(core+bloom)+head*.75;
    ippSetEmission(beam*(1.55*head+.58*lit*core));
    return vec4(beam,min(1.,alpha));
  }
  if(k==4.) {
    vec2 halfSize=p_dimensions.xy*.5;
    vec2 edge=abs(q)*(p_dimensions.xy+.64)-halfSize;
    float d=length(max(edge,0.))+min(0.,max(edge.x,edge.y));
    // Keep the bottom stroke one pixel above its intersection with the
    // opaque shelf. Otherwise the depth test cuts it into dashes.
    vec2 pixels=edge/(fp*(p_dimensions.xy+.64));
    if(q.y<0.) pixels.y+=1.;
    float stroke=clamp(1.1-abs(max(pixels.x,pixels.y)),0.,1.);
    float halo=.064*spot(d,.032)+.013*spot(d,.095);
    return vec4(mix(ice,white,.28),.64*stroke+halo);
  }
  if(k>4.5){
    vec2 signal=traceSignal(k>5.1?1.:0.,energy);
    float lit=signal.x;
    // The 1.5 m square face is centered on the trace endpoint.
    float d=length(q)*1.5;
    float core=band(d,.086,max(fwidth(d),.001));
    float halo=spot(d,.22)*(.17+.54*lit);
    vec3 color=mix(tint,white,core*(.14+.86*signal.y));
    ippSetEmission(color*(.35+lit)*core);
    return vec4(color,mix(halo,.76+.24*lit,core));
  }
  if(face==4. || face==5.) {
    float pixel=min(fwidth(v_weight),fwidth(face==4.?pos.x:pos.z));
    vec2 light=hologram(energy,pixel,true);
    float fade=.21+.79*spot(length(pos.xz),20.);
    float alpha=.18*light.x+.12*light.y;
    return vec4(mix(tint,white,.42*light.y),fade*min(.21,alpha));
  }
  vec2 dim=face>2.5?p_dimensions.xz:(face>1.5?p_dimensions.zy:p_dimensions.xy);
  // At a shared crease the two faces each draw half a line. On the outer
  // silhouette keep the bright core one pixel inside the mesh, so fractional
  // coverage of the last sample cannot switch a bright line on or off.
  // Top UVs run along +X/-Z. Side U runs back-to-front on the left,
  // front-to-back on the right, and along +X on the forward face.
  vec3 ray=v_normal.y>0.?-v_normal:v_normal;
  vec2 along=face>2.5?vec2(ray.x,-ray.z)
                      :vec2(face>1.5?sign(ray.x)*ray.z:ray.x,ray.y);
  vec2 inset=step(vec2(0.),along*sign(q))*min(vec2(1.),.25/fp);
  vec2 pixels=gap/fp;
  vec2 stroke=clamp(1.09-abs(pixels-inset),0.,1.);
  float edge=max(stroke.x,stroke.y);
  float px=max(0.,min(pixels.x,pixels.y));
  float d=max(0.,min(gap.x*dim.x,gap.y*dim.y));
  float rim=exp(-px*.65)*.11+exp(-d*8.)*.068;
  float sheen=spot(uv.x+.33*uv.y-.18,.23)+.53*spot(uv.x-.44*uv.y-.71,.21);
  float fade=.12+.88*spot(length(pos.xz),25.);
  vec3 c=${rgb("deck")};
  float opacity=1.;
  if(k<1.5){
    float sweep=.5+.5*cos(phase-.42*pos.x-.27*pos.z);
    sweep*=sweep;
    float radius=dot(abs(q)*dim,vec2(1.));
    float ripple=energy*spot(radius-signalTravel(pulse)*dot(dim,vec2(.66)),1.12);
    // Carry the world lattice across the bevel. Front/back faces
    // vary along X, left/right faces along Z. Ignore the constant axis.
    vec2 lines=tileLines(pos.xz);
    float seam=face>2.5?max(lines.x,lines.y):(face>1.5?lines.y:lines.x);
    c+=(${rgb("neutral")}*.046+tint*.018*(sweep+2.6*ripple))*seam*(1.-edge);
    if(face>2.5) {
      c+=${rgb("line")}*(.024+.072*sheen);
      c+=tint*(.003+.013*sheen)*exp(-d*.7);
      c+=white*.014*sheen+tint*.034*exp(-d*6.);
    }else{
      // One continuous cut face, with a brighter upper lip.
      c*=.42+.78*smoothstep(.15,.83,uv.y);
      c+=tint*.012*uv.y+white*(.018*uv.y*uv.y+.014*sheen);
    }
    c+=tint*(.073*edge+rim*.21+(.04*sweep+.28*ripple)*(edge+rim))+white*.089*edge;
    if(k>1.1) c+=tint*(.009+(.14+.05*sweep)*edge+.032*exp(-px*.28));
    // Ease the cut face into shadow beneath the bevel.
    if(face<2.5) c*=.14+.86*smoothstep(-.25,.84,uv.y/fp.y);
  }else if(k<2.5){
    float side=face>1.5?.7:1.;
    c=${rgb("deck")}+side*${rgb("line")}*.18*(.54+sheen);
    if(face>2.5){
      vec2 lines=tileLines(pos.xz);
      c+=ice*(.055*max(lines.x,lines.y)*smoothstep(.75,2.,px)+.034*sheen);
    }else{
      c*=.53+.48*uv.y;
      c+=tint*.18*uv.y*uv.y+vec3(.026,.015,.007)*sheen;
    }
    c+=mix(tint,${rgb("neutral")},.36)*(edge*.53+rim*.33);
    c+=ice*energy*spot(abs(q.x)-.65*signalTravel(pulse),.09)*(.08+edge+.55*rim);
  }else{
    float top=step(2.5,face);
    float bevel=exp(-d*17.);
    float pool=spot(uv.y,.17)*(1.-top);
    c=tint*(.046+.086*sheen+.17*top+.52*pool);
    c+=white*(.09*bevel+.05*pool*sheen);
    opacity=.58+.13*top;
    float pixel=min(fp.x*dim.x,fp.y*dim.y);
    vec2 light=hologram(energy,pixel,false);
    c+=tint*light.x+white*light.y;
    ippSetEmission(fade*(tint*light.x*.54+white*(light.y*.84+.42*edge)));
    opacity+=.32*light.x;
    c+=tint*rim*.72+white*edge*.69;
    opacity+=edge*.67+rim*.45;
  }
  return vec4(c*fade,clamp(opacity,0.,1.));
}`;
