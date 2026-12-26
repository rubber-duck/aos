// The light of a message, for the glass shader. It looks like the packets that
// run on the ground by themselves, but it is brighter and lights the tiles
// beside its line.

/** How long a light takes between a floor and the ground, in seconds. */
export const fall = 0.16;
/** How long it gathers on the ground before it leaves a spot. */
export const gather = 0.4;
/** How long the flash lasts that it ends in without a receiver. */
export const flash = 0.9;
/** How long a floor ripples when something reaches it. */
export const pulseSeconds = 1.32;
/** How long its tail is, in cells. */
export const tail = 6;

/**
 * `p_states` has the start and the end along the main axis, then the same
 * across it. `p_waves` has the turn, the axis (1 is Z) and the seconds that
 * `p_appear` stands for. `p_carry` says which ends are open, and `p_delay` is
 * the speed. The part at the edge of a floor has only the times at which the
 * light passes its top and its foot.
 */
export const message = (rgb) => `
// The light where the head passed "since" seconds ago, and that of the head.
vec2 passing(float since) {
  if(since<=0.) return vec2(0.);
  float behind=since*p_delay;
  float fade=max(0.,1.-behind/${tail.toFixed(1)});
  float head=max(0.,1.-.8*behind)*smoothstep(0.,.15,behind);
  return vec2(.6*fade*fade+head,head);
}
// How far a point is from a leg, and how far along the way that is.
vec2 leg(vec2 p, vec2 from, vec2 to, float before) {
  vec2 way=to-from;
  float span=max(abs(way.x)+abs(way.y),.0001);
  float t=clamp(dot(p-from,way)/(span*span),0.,1.);
  return vec2(length(p-from-way*t),before+t*span);
}
// A front of light over whole tiles, "age" seconds after it left its spot.
float front(vec2 tile, vec2 spotAt, float age) {
  vec2 away=abs(tile-spotAt);
  float far=.45*(away.x+away.y)+.55*max(away.x,away.y)-.5;
  return age<0.?0.:spot(far-7.*age,.85)*exp(-3.4*age);
}
vec4 lit(vec2 light, float line, float face, float rim) {
  vec3 tint=p_tint, white=mix(p_tint,${rgb("text")},.75);
  vec3 c=tint*light.x*(line+.16*face+.85*rim)+white*light.y*(line+.12*face+.5*rim);
  float alpha=clamp(max(c.r,max(c.g,c.b)),0.,1.);
  ippSetEmission(tint*.5*light.x*(line+.35*rim)+white*.8*light.y*line);
  return vec4(c/max(alpha,.001),alpha);
}
vec4 messageGround(vec2 g) {
  bool alongZ=p_waves.y>.5;
  vec2 p=alongZ?g.yx:g;
  vec2 pixel=pixelSpan(p);
  float now=p_appear*p_waves.z;
  float left=p_carry.x>.5?${gather.toFixed(4)}:${fall.toFixed(4)};
  float a=p_states.x, b=p_states.y, turn=p_waves.x;
  vec2 from=vec2(a,p_states.z), to=vec2(b,p_states.w);
  vec2 one=vec2(turn,from.y), two=vec2(turn,to.y);
  float first=abs(turn-a), second=first+abs(to.y-from.y);
  float there=left+(second+abs(b-turn))/p_delay;
  vec2 tile=floor(p)+.5;
  vec2 legs[3];
  vec2 tiles[3];
  legs[0]=leg(p,from,one,0.); tiles[0]=leg(tile,from,one,0.);
  legs[1]=leg(p,one,two,first); tiles[1]=leg(tile,one,two,first);
  legs[2]=leg(p,two,to,second); tiles[2]=leg(tile,two,to,second);
  float thin=max(pixel.x,pixel.y);
  vec2 line=vec2(0.), glow=vec2(0.);
  for(int i=0;i<3;++i) {
    float d=legs[i].x;
    float core=clamp(1.-(d-.03)/thin,0.,1.)+.3*spot(d,.13);
    line=max(line,core*passing(now-left-legs[i].y/p_delay));
    // Only the tiles that touch the line, each as a whole.
    if(tiles[i].x<.6) glow=max(glow,passing(now-left-tiles[i].y/p_delay));
  }
  // It leaves a spot and ends in one as rings of tiles.
  float rings=0., heart=0.;
  if(p_carry.x>.5) {
    float ahead=left-now;
    rings=max(rings,front(tile,from,ahead)*step(0.,now)*smoothstep(0.,.1,now));
    heart=max(heart,ahead>=0.?spot(length(p-from),.12+.5*ahead)*(1.-ahead/left):0.);
  }
  if(p_carry.y>.5) {
    float age=now-there;
    rings=max(rings,front(tile,to,age));
    heart=max(heart,age>=0.?spot(length(p-to),.2+1.6*age)*exp(-6.*age):0.);
  }
  vec2 near=1.-smoothstep(vec2(.15),vec2(.38),pixel);
  vec3 shape=tileShape(p,pixel,near);
  float face=shape.x, rim=shape.y;
  vec2 light=vec2(max(.55*glow.x,1.2*rings),.35*glow.y+.35*rings*rings);
  vec4 ground=lit(light,0.,face,rim);
  vec4 wire=lit(line+vec2(heart),1.,0.,0.);
  ippSetEmission(p_tint*(.22*light.x*rim+.5*line.x+.5*heart)+${rgb("text")}*.7*(line.y+.6*heart));
  float alpha=wire.a+ground.a*(1.-wire.a);
  return vec4((wire.rgb*wire.a+ground.rgb*ground.a*(1.-wire.a))/max(alpha,.001),alpha);
}
// The edge of a floor, from its top at uv.y=1 to the ground.
vec4 messageEdge(vec2 uv) {
  float d=abs(uv.x-.5);
  float thin=fwidth(uv.x);
  float now=p_appear*p_waves.z;
  vec2 light=passing(now-mix(p_waves.y,p_waves.x,uv.y));
  float core=clamp(1.-(d-.03)/max(thin,.0001),0.,1.)+.34*spot(d,.14)+.1*spot(d,.32);
  return lit(light,core,0.,0.);
}`;
