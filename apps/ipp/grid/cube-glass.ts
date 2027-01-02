// The assistant: a cube of 4 x 4 x 4 pieces that floats over the World. A piece is
// as large as a tile of the ground and has the same gaps, so the cube stands over
// whole tiles, and a piece that leaves it is a tile wherever it goes. Each is a
// lamp behind dark glass. The pieces never turn. They only move along the grid,
// whatever the cube does, so a still picture always shows straight rows.
//
// It can do several things at once, and then they share its pieces: each has only
// one owner, and what comes later takes the ones that are left. What the user has
// to read is on the first slice, which stays, and thinking moves those behind it.
//
// moods1   listening, thinking, speaking, at work
// moods2   waits for the user, failed, done, asleep
// think    how many moves its slices have made since it began to think
// trail    how far its last slice is behind the first along each axis, in pieces
// pull     how far its front slice is drawn out, how wide each piece of that gets,
//          how much of it is a page, and how far the lower half has fallen
// reaches  the light of the user on the pieces that stand for a question, and the
//          light of the cube itself on those that reach for something in the Shell
// count    steps that are done, pieces that are away, whether a step is running,
//          and how high the middle of the cube is above the ground, in pieces
// appear   from 0 to 1 while it is built out of the tiles below it, and 2 for a
//          piece on its own
// voice*   see voice.ts
import { idleSeconds, tileSize } from "../web/ground.mjs";
import { Mesh } from "./diagram-mesh.ts";
import { basics, glsl, helpers, lightOf, rgb, shine } from "./shade.ts";
import { voiceParameters } from "./voice.ts";
import type { Material } from "./types.ts";

/** How many pieces an edge has. */
export const edge = 4;
/** One that is inside, which is lit when nothing else is. */
export const core = Math.floor(edge / 2) * (1 + edge + edge ** 2);
/** How wide the gap is that runs through it while it thinks, in pieces. */
export const gap = 2;
/** How long a voice needs from one slice to the next, in seconds: into the cube
 *  when it is the user's, and out of it when it is its own. */
const enters = 0.13;
export const leaves = 0.08;
/** A color looks brighter than white, so these make it as quiet as the user's voice. */
export const spoken = { pieces: 0.55, tiles: 0.4 };
/** How far the first and the last piece of a row are from its middle. */
const half = (edge - 1) / 2;

type Axis = 0 | 1 | 2;
/** The sides of a piece: which way each looks, and its two other axes. */
const sides: [axis: Axis, way: 1 | -1, a: Axis, b: Axis][] = [
  [2, 1, 0, 1],
  [2, -1, 0, 1],
  [0, 1, 2, 1],
  [0, -1, 2, 1],
  [1, 1, 0, 2],
  [1, -1, 0, 2],
];
/**
 * All pieces, each around its place. The third lane says which one it is and
 * which of its sides. Pieces that are first in the mesh are drawn first. With
 * `only` there is just that one.
 */
export function cubeMesh(only?: number) {
  const mesh = new Mesh();
  for (let n = 0; n < edge ** 3; n++) {
    if (only !== undefined && n !== only) continue;
    const place = [
      n % edge,
      Math.floor(n / edge) % edge,
      Math.floor(n / edge ** 2),
    ];
    sides.forEach(([axis, way, a, b], side) => {
      const corner = (u: number, v: number) => {
        const p = place.map((i) => i - half);
        p[axis] += way / 2;
        p[a] += u - 0.5;
        p[b] += v - 0.5;
        return p;
      };
      const first = mesh.count;
      for (const [u, v] of [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ])
        mesh.vertices.push(...corner(u, v), u, v, (n * 8 + side) / 1024);
      // Counterclockwise from outside.
      const turned = (axis !== 2) !== way > 0 ? [0, 1, 2, 3] : [0, 3, 2, 1];
      const at = turned.map((i) => first + i);
      mesh.indices.push(at[0], at[1], at[2], at[0], at[2], at[3]);
    });
  }
  // Nobody sees these. They make room for pieces that are away from their place.
  for (const far of [-16, 16]) {
    const first = mesh.count;
    for (let i = 0; i < 3; i++) mesh.vertices.push(far, far, far, 0, 0, 1);
    mesh.indices.push(first, first + 1, first + 2);
  }
  return mesh.finish();
}

const varyings = (way: "in" | "out") => `
flat ${way} vec3 rimLight;
flat ${way} vec3 faceLight;
flat ${way} vec4 how;     // glass, joined, hole, done
flat ${way} vec3 outward; // 1 on the outside of the cube, a top, how far its edge is
${way} vec2 plan;         // the place on the side of the whole cube, in pieces
`;

export const cubeGlass = {
  parameters: {
    idle: "f32",
    lost: "f32",
    moods1: "vec4",
    moods2: "vec4",
    think: "f32",
    trail: "vec3",
    pull: "vec4",
    reaches: "vec2",
    count: "vec4",
    appear: "f32",
    ...voiceParameters,
  },
  vertex: `${basics}
${shine}
${varyings("out")}
// How loud a meter of five lamps is "after" seconds. It is there at once and
// falls slowly, and each band hears another part of a syllable. "who" is 1 for
// the user and -1 for the cube.
float band(float x, float after, float who) {
  const float span=${glsl(2.4)};
  vec4 a=p_voiceAges1*span-after, b=p_voiceAges2*span-after;
  vec4 up=clamp(a/.07,0.,1.)*clamp(1.-(a-.07)/.95,0.,1.);
  vec4 vp=clamp(b/.07,0.,1.)*clamp(1.-(b-.07)/.95,0.,1.);
  vec4 n=vec4(0.,1.,2.,3.);
  vec4 wa=.34+.66*fract(52.98*fract(n*.37+x*.217+.11)), wb=.34+.66*fract(52.98*fract((n+4.)*.37+x*.217+.11));
  wa*=1.15-.13*abs(x+.5); wb*=1.15-.13*abs(x+.5);
  vec4 la=max(vec4(0.),who*p_voiceLevels1)*up*wa, lb=max(vec4(0.),who*p_voiceLevels2)*vp*wb;
  vec4 m=max(la,lb);
  return max(max(m.x,m.y),max(m.z,m.w));
}
const float N=${glsl(edge)}, H=${glsl(half)};
// How far its front slice has left it, and how much the one at "z" is the first
// that is still there.
float opened() { return clamp(2.*p_pull.x,0.,1.); }
float front(float z) { return mix(step(abs(z-H),.5),step(abs(z-H+1.),.5),opened()); }
// Where the slice at "z" is while it thinks, and how much it moves. Each goes back
// by the width of the gap, the last one first, and they come home in the reverse
// order. So the gap runs through the cube and back, and no slice ever meets another
// one. The first stays, and the last stays back while pieces of it are away.
float ease(float x) { x=clamp(x/.62,0.,1.); return x*x*(3.-2.*x); }
vec2 latch(float z) {
  float d=H-z, f=mod(p_think,4.);
  // For people who want no motion it is below 0, and the cube stands open.
  float away=ease(f-.45*(N-1.-d)), home=ease(f-2.-.45*(d-1.));
  vec2 now=p_think<0.?vec2(step(1.5,d),0.):vec2(away-home,4.*(away*(1.-away)+home*(1.-home)));
  return mix(now,vec2(1.,0.),step(N-1.5,d)*clamp(p_count.y,0.,1.))*step(.5,d)*(1.-front(z));
}
// The first pieces at the front stand for something: those on the right for a
// question, and those on the left for what it does in the Shell.
float asking(float x) { return p_moods2.x*step(H-.5,x); }
float reaching(float x) { return p_reaches.y*step(x,.5-H); }
// Which step a piece stands for, from below and from the front. The pieces that
// stand for something else are left out.
float stepOf(vec3 k) {
  float d=H-k.z-opened(), row=N-p_moods2.x-p_reaches.y, x=k.x+H, y=k.y+H;
  return mix(y*row+x-p_reaches.y+N*N*min(0.,d),N*row+(d-1.)*N*N+y*N+x,clamp(d,0.,1.));
}
// Pieces leave from the top, at the back, where nothing else needs them.
float leaving(vec3 k) { return (H-k.y)*N*N+(H+k.z)*N+k.x+H; }
float gone(vec3 k) { return clamp(p_count.y-leaving(k),0.,1.); }
void materialVertex() {
  float bits=floor(a_color.z*1024.+.5), n=floor(bits/8.), side=bits-8.*n;
  rimLight=faceLight=vec3(0.); how=vec4(0.); outward=vec3(0.); plan=vec2(0.);
  v_position=v_normal=vec3(0.); v_color=a_color; v_uv=a_position.xz; v_weight=1.;
  if(n>N*N*N-.5) { gl_Position=vec4(2.,2.,2.,1.); return; }
  vec3 cell=vec3(mod(n,N),mod(floor(n/N),N),floor(n/(N*N)))-H;
  vec3 corner=a_position-cell;
  vec3 scale=vec3(length(u_model[0].xyz),length(u_model[1].xyz),length(u_model[2].xyz));
  vec3 ray=normalize(vec3(u_mvp[0].z,u_mvp[1].z,u_mvp[2].z)/scale);
  // The farthest piece is drawn first, from wherever one looks.
  vec3 k=cell*vec3(ray.x>0.?-1.:1.,ray.y>0.?-1.:1.,ray.z>0.?-1.:1.);
  vec3 normal=side<.5?vec3(0.,0.,1.):side<1.5?vec3(0.,0.,-1.):side<2.5?vec3(1.,0.,0.):side<3.5?vec3(-1.,0.,0.):side<4.5?vec3(0.,1.,0.):vec3(0.,-1.,0.);
  bool away=dot(normal,ray)>=0.;
  bool alone=p_appear>1.5;
  if(alone) k=vec3(0.);
  vec3 a=abs(k);
  float shell=max(a.x,max(a.y,a.z)), inner=mod(N,2.)>.5?0.:.5;
  // How many places it is from the middle of its side.
  float ring=a.x+a.y+a.z-shell-min(a.x,min(a.y,a.z))-inner;
  float time=p_idle*${glsl(idleSeconds)};
  float listens=p_moods1.x, thinks=p_moods1.y, speaks=p_moods1.z, works=p_moods1.w;
  float waits=p_moods2.x, failed=p_moods2.y, done=p_moods2.z, sleeps=p_moods2.w;
  float busy=clamp(listens+thinks+speaks+works+waits+failed+done+p_reaches.y,0.,1.);
  vec3 at=k, size=vec3(${glsl(tileSize)});
  bool skin=alone||shell>H-.5;
  float glass=skin?1.:0., apart=0., hole=0.;
  Shine s=Shine(vec3(0.),vec3(0.));
  vec3 behind=p_trail/(1.+abs(p_trail)/7.);
  float rush=min(1.,length(behind)*.3);
  // What is left for its voice and its steps: how much of this piece, and how
  // many slices are in front of it.
  float first=front(k.z), asks=first*asking(k.x), reach=first*reaching(k.x);
  float left=1.-max(asks,reach), voice=max(listens,speaks);
  float deep=max(0.,H-k.z-opened());

  // At rest the middle of it is lit, and it breathes with the ground.
  float core=shell<inner+.5?1.:0., breath=.5+.5*sin(6.2831853*time/8.);
  float alive=(1.-sleeps)*(1.-failed);
  shine(s,mix(mix(agentLight,waitsLight,waits),doneLight,done),core*alive*(1.-listens)*(1.-speaks)*(1.-thinks)*mix(steadyLight,freshLight,breath)*(alone||inner<.1?1.:mix(.5,.9,done)),1.);

  // Listening: each column is a band of what the user says. The front is now,
  // and each row behind it is a moment earlier. While it thinks as well, only the
  // front is for a voice, and the rows behind it move.
  float heard=N*band(k.x,deep*${glsl(enters)},1.)*listens;
  float lamp=clamp(heard-(k.y+H),0.,1.), fades=mix(.8,.4,deep*.25), hears=left*mix(1.,first,thinks);
  shine(s,youLight,hears*listens*lamp*fades,1.);
  shine(s,youLight,hears*listens*traceLight*step(k.y,.5-H)*(1.-lamp),0.);
  float over=hears*lamp;

  // Speaking is the reverse: its voice starts at the back and comes out at the
  // front, and from there it goes on to the user. Who speaks at the same time is
  // heard first.
  float said=N*band(k.x,(H+k.z)*${glsl(leaves)},-1.)*speaks;
  lamp=clamp(said-(k.y+H),0.,1.);
  shine(s,agentLight,${glsl(spoken.pieces)}*hears*speaks*(1.-over)*lamp*fades,1.);
  shine(s,agentLight,hears*speaks*(1.-listens)*traceLight*step(k.y,.5-H)*(1.-lamp),0.);

  // Thinking: the slices behind the first one go back and come home, with all that
  // is on them. So they can be seen past whatever the first one shows.
  vec2 slide=latch(k.z);
  float slides=alone?0.:thinks*(1.-rush);
  at.z-=${glsl(gap)}*slides*slide.x;
  shine(s,agentLight,thinks*.1*glass+slides*.42*slide.y,.3*slide.y);
  apart+=thinks;

  // At work: each step that is done fills one piece of the front, from below. The
  // next one is open. Under a voice they are only a trace.
  float nth=stepOf(k), steps=p_count.x, quiet=left*works*(1.-.7*voice);
  float filled=clamp(steps-nth,0.,1.), next=clamp(1.-abs(nth-steps),0.,1.)*p_count.z;
  shine(s,agentLight,quiet*filled*steadyLight,1.);
  shine(s,agentLight,quiet*next*(.55+.45*sin(6.2831853*time/1.6)),0.);

  // It waits for the user: one piece stands up like the flag of a floor, and the
  // pieces below it are the way from there to the middle.
  float flag=step(H-.5,k.y), answered=p_reaches.x;
  at.y+=.5*asks*flag*(1.-1.35*answered);
  shine(s,waitsLight,asks*flag*steadyLight*1.2*(1.-answered),1.6);
  shine(s,waitsLight,asks*(1.-flag)*traceLight*(1.-answered),0.);
  // The answer pushes it down, in the light of the user.
  shine(s,youLight,answered*first*step(H-.5,k.x)*(.35+.5*flag),.5);
  // It reaches for something in the Shell from the other side.
  shine(s,agentLight,reach*mix(.3,1.,flag),1.);
  apart+=max(asks,reach);

  // It failed: its lower half has fallen, and a gap goes through its middle.
  float lower=step(k.y,0.), lips=step(a.y,inner+.25);
  at.y-=p_pull.w*lower;
  shine(s,failedLight,failed*(lips*steadyLight+(1.-lips)*traceLight)*glass,lips*.45);
  apart+=failed*lips;

  // Done: the gaps close and its edge is one line. The pieces stay visible in it.
  size=mix(size,vec3(1.),done);
  shine(s,doneLight,done*.045*glass,0.);

  // A part of it is away and works somewhere else. Its place stays open.
  hole=step(.5,gone(k));
  if(hole>.5) { s.rim=agentLight*.5; s.face=vec3(0.); }

  // While it flies the first slice leads and the others follow.
  at+=behind*(.5+.5/H*sign(behind)*k);
  shine(s,agentLight,rush*.4*glass,.2);
  apart+=rush;

  // Its front slice slides out to the side. There its pieces get thinner and wider
  // until they close to one page, which is as high as the cube.
  float wall=step(H-k.z,.5), drawn=wall*clamp(p_pull.x,0.,1.), page=wall*p_pull.z;
  at.x+=drawn*(N+1.)+page*(p_pull.y-1.)*(k.x+H+.5);
  glass=max(glass,step(.001,p_pull.x));
  if(wall>.5) { s.rim*=1.-drawn; s.face*=1.-drawn; }
  size=mix(size,vec3(1.002),page);
  size.x=mix(size.x,p_pull.y+.002,page);
  size.z=mix(size.z,.25,page);
  at.z+=.375*page;
  shine(s,mix(mix(agentLight,waitsLight,waits),youLight,listens),.55*drawn*(1.-page),.4);
  apart=mix(apart,1.,drawn*(1.-page));

  // It floats. What stands still for the user to read does not.
  at.y+=.1*sin(6.2831853*time/8.)*alive*(1.-done)*(1.-waits)*(1.-p_pull.x)*(1.-min(1.,length(behind)));

  // It is built out of the tiles below it, the top first.
  float when=.17*(2.-k.y)+.035*ring+.09*tileSeed(k.xz*3.+k.y);
  float there=clamp((p_appear*1.35-when)/.4,0.,1.);
  there=1.-pow(1.-there,3.);
  at.y=mix(-p_count.w-.5,at.y,there);
  if(p_appear<1.) {
    shine(s,agentLight,.9*(1.-there)*step(.001,there),.6);
    apart+=1.-there;
  }

  bool hidden=away || size.x<.02 || there<.001;
  vec3 vertex=at+corner*size;
  // The camera looks down, so what floats is in front of its own light.
  gl_Position=hidden?vec4(2.,2.,2.,1.):u_mvp*vec4(vertex,1.);
  rimLight=s.rim; faceLight=s.face;
  apart=min(1.,apart);
  float outside=dot(k,normal)>H-.5?1.:0., one=page;
  how=vec4(glass>.5?1.:max(apart*.7,0.),one,hole,done);
  outward=vec3(outside*(1.-drawn),step(.5,normal.y),busy);
  plan=abs(normal.z)>.5?(k+corner).xy:abs(normal.x)>.5?(k+corner).zy:(k+corner).xz;
  v_position=(u_model*vec4(vertex,1.)).xyz;
  v_normal=ray;
}`,
  fragment: `${helpers}
${varyings("in")}
vec4 materialFragment() {
  vec2 uv=v_color.xy, fp=pixelSpan(uv), gap=.5-abs(uv-.5), pixels=gap/fp;
  vec2 stroke=clamp(1.25-pixels,0.,1.);
  float line_=max(stroke.x,stroke.y)*(1.-how.y), near=min(gap.x,gap.y);
  bool top=outward.y>.5;
  // The edge of the whole cube is a tube, and the gaps in it are fine lines.
  vec2 rest=${glsl(edge / 2)}-abs(plan), span=pixelSpan(plan);
  float outline=outward.x*clamp(1.35-min(rest.x/span.x,rest.y/span.y),0.,1.);
  float own=max(rimLight.r,max(rimLight.g,rimLight.b)), full=max(faceLight.r,max(faceLight.g,faceLight.b));
  float sheen=spot(uv.x+.33*uv.y-.18,.3);
  if(how.z>.5) {
    // The place of a piece that is away.
    vec3 c=neonHue(rimLight)*line_*1.1;
    return vec4(c/.3,.3*line_);
  }
  if(neon()<=0.) {
    vec3 c=${rgb("deck")}*(top?1.5:1.)+${rgb("line")}*(.05*sheen+.28*line_+.5*outline);
    c+=rimLight*.8*line_+faceLight*(top?.5:.36)*(1.-.35*smoothstep(.0,.5,.5-near));
    c+=${lightOf("done")}*how.w*outward.x*(.16*exp(-5.*min(rest.x,rest.y))+.7*outline);
    return vec4(c,how.x*.94*(1.-.25*step(full+own,.01)));
  }
  float calm=mix(calmLight(),1.,outward.z);
  vec3 r=neonHue(rimLight), f=neonHue(faceLight);
  float pale=smoothstep(.4,.7,min(f.r,min(f.g,f.b))/max(.0001,max(f.r,max(f.g,f.b))));
  f*=1.-.5*pale; r*=1.-.3*pale;
  float lamps=neonLamps(uv,7.), hot=spot(length((uv-.5)*vec2(1.,1.)),.62);
  vec3 c=neonDark(${rgb("deck")}+${rgb("line")}*.16*(.4+sheen))*(top?1.25:.8);
  c+=neonCold*(.05*line_+.55*outline)*(1.-min(1.,full+.5*own))*roomLight();
  c+=r*line_*3.2+f*((top?1.25:.95)*mix(.3,1.25,lamps)*mix(.55,1.1,hot)+1.4*line_);
  // Finished, a thin line goes around all of it, and its light fades inward.
  c+=neonHue(${lightOf("done")})*how.w*outward.x*(.1*exp(-3.5*min(rest.x,rest.y))+.95*outline);
  float alpha=how.x*mix(.74,.9,outward.x*.5+.5*min(1.,full))*mix(1.,.97,line_);
  alpha=max(alpha,min(.9,full+own*line_));
  return vec4(c*calm,alpha);
}`,
} satisfies Material;
