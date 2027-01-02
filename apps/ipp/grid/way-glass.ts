// The material of everything that goes from one place to another over the
// ground: messages and their answers, the light that opens and closes a floor,
// the line to the floor of an owner, an agent that points at something, and
// transfers. They share one shape of line, one kind of head and one speed.
//
// A way leaves the edge of a floor, turns twice or, around another floor, four
// times, and ends at the edge of another one. It is drawn in three parts: the ground, and the two edges that it climbs.
// All three share their numbers. Lengths are in cells along the way, 0 is the
// foot of the first edge, and nothing here knows the time. Clips and springs
// move the numbers, so an end may come at any moment.
//
// kind   0 the ground and 1 an edge for a light that runs, 2 and 3 the same for
//        a transfer, and 4 what the ground keeps of the lights that took it
// way    the start and the end along the main axis, then the same across it
// lane   for the ground where the way turns, 1 if the main axis is Z, then where
//        it turns the last time and the place across that it goes there on. For
//        an edge the place on the way at the ground and at its top
// run    where the head is, how far the line behind it reaches, how much that
//        has come apart, and how strong it is
// head   0 a point with a tail, 1 a bar or 2 nothing, how many of them, and how
//        far apart they are
// trail  the color of the line that stays
// stop   how far the bar of a failure reaches at the end, and its light
// heat   for 4: how much the way has kept
import { ground } from "../web/ground.mjs";
import { basics, glsl, helpers, lightOf, rgb, shine } from "./shade.ts";
import type { Material } from "./types.ts";

export const wayKinds = {
  run: 0,
  runEdge: 1,
  stream: 2,
  streamEdge: 3,
  warm: 4,
};
export const wayHeads = { point: 0, bar: 1, none: 2 };
/** How long the tail of a light is, in cells. */
export const tail = 5.5;
/** How long the bar of an answer is: just the edge that its mark is missing. */
export const bar = 0.92;
/** How far apart lights are that follow each other at once, in cells. */
export const spacing = 0.62;

export const wayGlass = {
  parameters: {
    dimensions: "vec3",
    tint: "vec3",
    kind: "f32",
    idle: "f32",
    lost: "f32",
    raise: "f32",
    way: "vec4",
    lane: "vec4",
    run: "vec4",
    head: "vec3",
    trail: "vec3",
    stop: "vec2",
    heat: "f32",
  },
  vertex: `${basics}
${shine}
flat out vec3 eye;
bool edgeKind() { return p_kind>.5 && p_kind<1.5 || p_kind>2.5 && p_kind<3.5; }
void materialVertex() {
  vec3 vertex=a_position;
  float scale=length(u_model[1].xyz);
  if(edgeKind() && a_color.y>.5) vertex.y+=p_raise/max(scale,.0001);
  eye=eyeOnGround();
  gl_Position=u_mvp*vec4(vertex,1.);
  gl_Position.z-=(edgeKind()?.00012:.00006)*gl_Position.w;
  v_position=(u_model*vec4(vertex,1.)).xyz;
  v_color=a_color;
  v_normal=lookOnGround();
  v_uv=a_color.xy;
  v_weight=0.;
}`,
  fragment: `${helpers}
${ground(rgb)}
flat in vec3 eye;
// How far a point is from one leg of the way, and how far along that is.
vec2 leg(vec2 p, vec2 from, vec2 to, float before) {
  vec2 way=to-from;
  float span=abs(way.x)+abs(way.y);
  float t=span<.001?0.:clamp(dot(p-from,way)/(span*span),0.,1.);
  return vec2(length(p-from-way*t),before+t*span);
}
vec4 lit(vec3 c, vec3 emission) {
  // What stays without a connection is no longer current.
  float lamp=mix(1.,.55,groundLost());
  c*=lamp; emission*=lamp;
  if(neon()>0.) return neonOver(neonLit(c,7.));
  float alpha=clamp(max(c.r,max(c.g,c.b)),0.,1.);
  ippSetEmission(emission/max(alpha,.05));
  return vec4(c/max(alpha,.001),alpha);
}
vec4 over(vec3 c) {
  c*=mix(1.,.4,groundLost());
  float alpha=clamp(max(c.r,max(c.g,c.b)),0.,1.);
  return vec4(c/max(alpha,.0001),alpha);
}
// The light at the place "s" of the way, "d" beside it: x is the light that
// runs, y its white heart and z the line that stays. "across" and "along" are
// the size of a pixel.
vec3 lightAt(float s, float d, float across, float along) {
  vec2 line=lineLight(d,.034,across);
  vec3 sum=vec3(0.);
  if(p_head.x<.5) {
    // One point for each, and a tail behind the last.
    float behind=p_run.x-s, train=(p_head.y-1.)*p_head.z;
    float nearest=clamp(floor(behind/max(p_head.z,.01)+.5),0.,p_head.y-1.)*p_head.z;
    float at=length(vec2(behind-nearest,d));
    // Those of a train are smaller, so that they can still be counted.
    float size=p_head.y>1.5?.1:.145;
    float after=behind-train;
    float fade=max(0.,1.-after/${glsl(tail)})*step(0.,after);
    float between=step(0.,behind)*step(after,0.)*.3;
    sum.x=(line.x+line.y)*(.75*fade*fade+between)+spot(at,size)+.3*spot(at,1.7*size);
    sum.y=(p_head.y>1.5?.6:.9)*spot(at,.75*size)+.4*line.x*max(0.,1.-1.1*after)*step(0.,after);
  } else if(p_head.x<1.5) {
    // A solid bar with square ends and no tail.
    float place=s-p_run.x-${glsl(bar / 2)};
    float solid=covered(place,${glsl(bar / 2)},along)*covered(d,.085,across);
    float near=length(vec2(max(0.,abs(place)-${glsl(bar / 2)}),d));
    sum.x=solid+.42*spot(near,.22);
    sum.y=.75*solid;
  }
  // The line is there for as long as something is open. When nobody knows how
  // it ends, it comes apart into pieces that shrink.
  float piece=p_run.z>.001?covered(fract(s+.5)-.5,.5*(1.-p_run.z)+along,along):1.;
  vec2 thin=lineLight(d,.022,across);
  sum.z=p_run.w*step(s,p_run.y)*piece*(thin.x+.5*thin.y);
  return sum;
}
vec3 whiteOf() { return mix(p_tint,${rgb("text")},.8); }
vec4 wayGround(vec2 g) {
  bool alongZ=p_lane.y>.5;
  vec2 p=alongZ?g.yx:g;
  vec2 pixel=pixelSpan(p);
  float turn=p_lane.x;
  float last=p_lane.z, aside=p_lane.w;
  vec2 legs[6];
  legs[0]=p_way.xz; legs[1]=vec2(turn,p_way.z); legs[2]=vec2(turn,aside);
  legs[3]=vec2(last,aside); legs[4]=vec2(last,p_way.w); legs[5]=p_way.yw;
  bool warm=p_kind>3.5, stream=!warm && p_kind>1.5;
  GroundHit hit=groundHit(g,v_normal);
  vec2 near=alongZ?hit.near.cell.yx+.5:hit.near.cell+.5;
  vec2 far=alongZ?hit.far.cell.yx+.5:hit.far.cell+.5;
  vec3 sum=vec3(0.);
  vec2 a=vec2(1e4,0.), b=a, line=a;
  vec2 pass=vec2(0.);
  float before=0., arrow=0.;
  for(int i=0;i<5;++i) {
    vec2 way=legs[i+1]-legs[i];
    float span=abs(way.x)+abs(way.y);
    vec2 at=leg(p,legs[i],legs[i+1],before);
    vec2 one=leg(near,legs[i],legs[i+1],before), two=leg(far,legs[i],legs[i+1],before);
    if(at.x<line.x) line=at;
    if(one.x<a.x && (!stream || span>.4)) {
      a=one;
      if(stream && one.x<.1) {
        // In every tile the light grows toward the receiver, so it has a
        // direction when it stands still.
        vec2 on=way/span;
        float along=dot(p-near,on)+.5, beside=abs(dot(p-near,vec2(-on.y,on.x)));
        float tip=along+1.1*beside-.98;
        arrow=pow(clamp(1.+tip,0.,1.),2.4)*(1.-smoothstep(-.02,.05,tip));
      }
    }
    if(two.x<b.x) b=two;
    if(!stream && !warm) {
      bool across=i==1||i==3;
      sum=max(sum,lightAt(at.y,at.x,across?pixel.x:pixel.y,across?pixel.y:pixel.x));
    }
    before+=span;
  }
  if(stream) {
    // Whole tiles, lit from the beginning to the end. The first and the last
    // one to change are brighter.
    if(a.x>=.1) return vec4(0.);
    float head=smoothstep(0.,1.2,p_run.x-a.y), end=1.-smoothstep(0.,1.2,p_run.y-a.y);
    float light=head*end*(1.+1.6*(1.-head)+1.1*(1.-end)*step(.01,p_run.y));
    vec3 c=p_tint*light*(hit.near.shape.x*(.045+.36*arrow)+.55*hit.near.shape.y);
    return lit(c,p_tint*light*.16*hit.near.shape.y);
  }
  if(warm) {
    // One light warms the tiles beside its line. More of them make it wider.
    vec2 off=max(vec2(0.),vec2(a.x,b.x)-.5)/(.3+.5*p_heat);
    vec2 on=p_heat*exp(-off*off)*vec2(.78+.44*hash(hit.near.cell+3.1),.78+.44*hash(hit.far.cell+3.1));
    on*=vec2(hit.near.alive,hit.far.alive);
    vec3 cold=mix(${rgb("line")},${rgb("cold")},.25), hot=mix(${rgb("line")},p_tint,.8);
    return over(groundLit(hit,on.x,on.y,mix(cold,hot,smoothstep(.05,.75,max(on.x,on.y)))*.2,.1,.06,.5));
  }
  // The tiles that touch the line catch some of its light, each as a whole.
  if(p_head.x<1.5) {
    vec2 behind=p_head.x<.5?p_run.x-vec2(a.y,b.y):vec2(a.y,b.y)-p_run.x;
    behind=max(behind-(p_head.y-1.)*p_head.z,min(behind,0.));
    vec2 fade=max(vec2(0.),1.-abs(behind)/mix(vec2(p_head.x<.5?4.:1.4),vec2(1.),step(behind,vec2(0.))));
    pass=fade*fade*step(vec2(a.x,b.x),vec2(.6))*(p_head.y>1.5?.36:.6);
  }
  vec3 tiles=groundLit(hit,pass.x,pass.y,mix(p_tint,whiteOf(),.3),.16,0.,.5);
  vec3 c=p_tint*sum.x+whiteOf()*sum.y+p_trail*sum.z+tiles;
  vec3 glow=p_tint*.5*sum.x+whiteOf()*.75*sum.y+tiles*.15+p_trail*.12*sum.z;
  if(p_stop.y>.001) {
    // A failure ends the way like a road that is closed: a bar across it, and
    // the last cells of the way in pieces.
    vec2 to=legs[5], q=p-to;
    float side=to.x>last||(to.x==last&&to.x>p_way.x)?-1.:1.;
    float foot=q.x*side;
    float bar=covered(foot-.05,.055,pixel.x)*covered(q.y,p_stop.x,pixel.y)
      +.4*spot(length(vec2(foot-.05,max(0.,abs(q.y)-p_stop.x))),.2);
    float back=before-line.y, piece=fract(back/.42);
    float pieces=covered(piece-.5,.3-.07*back,pixel.x/.42)*step(.3,back)*max(0.,1.-back/2.6);
    float red=(bar+pieces*covered(line.x,.045,pixel.y))*p_stop.y;
    c+=${lightOf("failed")}*red;
    glow+=${lightOf("failed")}*red*.55;
  }
  return lit(c,glow);
}
// The edge of a floor, from the ground at uv.y=0 to its top.
vec4 wayEdge(vec2 uv) {
  float s=mix(p_lane.x,p_lane.y,uv.y), tall=abs(p_lane.y-p_lane.x)+p_raise;
  vec2 px=fwidth(uv);
  if(p_kind>2.5) {
    float q=abs(uv.x-.5), face=covered(q,.46,px.x), rim=covered(q-.445,.018,px.x);
    float ramp=p_lane.y<p_lane.x?1.-uv.y:uv.y;
    float light=.8*smoothstep(0.,1.2,p_run.x-s)*(1.-smoothstep(0.,1.2,p_run.y-s));
    return lit(p_tint*light*(face*(.08+.16*ramp*ramp)+.55*rim),p_tint*light*.16*rim);
  }
  vec3 sum=lightAt(s,uv.x-.5,px.x,px.y*tall);
  return lit(p_tint*sum.x+whiteOf()*sum.y+p_trail*sum.z,p_tint*.5*sum.x+whiteOf()*.75*sum.y+p_trail*.12*sum.z);
}
vec4 materialFragment() {
  groundEye=eye;
  return p_kind>.5 && p_kind<1.5 || p_kind>2.5 && p_kind<3.5?wayEdge(v_color.xy):wayGround(v_position.xz);
}`,
} satisfies Material;
