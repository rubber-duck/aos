// The ground of the World: flat tiles without end under every application,
// each exactly as large as a tile of a floor and right below it. They are as
// solid as those and lie still, so every gap between them runs straight into
// the gap of what stands there. All that changes is one slow breath of light,
// in which places next to each other are a little apart. It means that AOS is
// alive, so it stops when the connection is lost. Whatever else happens here
// has a cause, and other materials draw it.
//
// `ground` returns GLSL. The World's materials use it, and so does the native
// client's loading screen. The browser's loading screen has only a 2D canvas,
// so the functions below give it the same tiles from the same numbers.
//
// Every rate counts whole turns of p_idle, so its loop has no seam. With
// reduced motion p_idle stays 0, which leaves the plain tiles.
import { seconds } from "./language.mjs";

/** How much of its cell a tile covers at rest, here and in every floor. */
export const tileSize = 0.92;
/** Diagram block fronts. Drawing and pointer hits use the same corner arcs. */
export const cornerRadius = (shape, height) =>
  height * (shape === "pill" ? 0.5 : shape === "round" ? 0.22 : 0);
export const quarterSegments = 6;
/** A store has two thin plates above its label, separated by the same gap
 * as the top of a block from the next level. Highest surface first. */
export const blockLip = 0.0625;
export function storeLayers(tall, step = 1) {
  const top = tall - 0.25 * step;
  const body = tall - 0.5 * step;
  return [
    [top + blockLip * step, tall],
    [body + blockLip * step, top],
    [0, body],
  ];
}
/** How long one turn of p_idle takes in the World, in seconds. */
export const idleSeconds = 128;
const breaths = idleSeconds / seconds.swell;
/** How far a tile of the ground dips while life leaves it or comes back. */
const groundDepth = 0.15;

/**
 * How the World is first seen: the point in the middle of the screen, the
 * camera's yaw and pitch in degrees and the height of the screen in cells. The
 * camera has no perspective. The loading screen looks through it as well, so
 * its ground is still there when the World appears.
 */
export function homeView(width, height) {
  const portrait = width < height;
  return [
    portrait ? 0 : 0.75,
    portrait ? 1 : 0.65,
    0,
    portrait ? 14 : 17,
    portrait ? 39 : 24,
    Math.max(17, (32 * height) / width),
  ];
}

const turn = 2 * Math.PI;
const fract = (n) => n - Math.floor(n);
const clamp = (n) => Math.max(0, Math.min(1, n));
const mix = (a, b, k) => a + (b - a) * k;
const hash = (x, z) => fract(52.982 * fract(x * 0.06711056 + z * 0.00583715));
const dot = (x, z, a, b) => x * a + z * b;
const awake = (idle) => {
  const near = clamp(Math.min(idle, 1 - idle) / 0.006);
  return near * near * (3 - 2 * near);
};
/** Where the tile at a cell is in the breath, from 0 to 1. `idle` is p_idle. */
export function tileLevel(x, z, idle) {
  const bend = 2.3 * Math.sin(turn * dot(x, z, 0.017, 0.011));
  const phase =
    1.5 * Math.sin(turn * dot(x, z, 0.071, -0.037) + bend) +
    1.5 * Math.sin(turn * dot(x, z, 0.034, 0.067) - bend);
  const swell = Math.sin(turn * idle * breaths + phase);
  const own = Math.sin(
    turn *
      (idle * (9 + Math.floor(7 * hash(x + 0.5, z + 0.5))) +
        hash(1.7 * z + 53, 1.7 * x + 53)),
  );
  return mix(1, 0.5 + 0.4 * swell + 0.1 * own, awake(idle));
}
/** Where the middle of a `view` like homeView is on the ground. */
export function viewMiddle([x, y, z, yaw, pitch]) {
  const [a, b] = [yaw, pitch].map((n) => (n * Math.PI) / 180);
  const far = y / Math.tan(b);
  return [x - far * Math.sin(a), z - far * Math.cos(a)];
}
/**
 * How much of its light the World's lamp sheds on a place. It is where the
 * camera looks, as large as the `view`.
 */
export function lampAt(x, z, view) {
  const [a, b] = viewMiddle(view);
  return Math.exp(
    -((0.78 * (x - a)) ** 2 + (z - b) ** 2) / (1.1 * view[5]) ** 2,
  );
}
/**
 * The face and the rim of a tile and the gap beside it, as linear light. `rgb`
 * gives the linear channels of a palette color, and `glow` is light from
 * something that stands on the ground.
 */
export function tileColors(rgb, idle, level, lamp, glow = 0) {
  const [ground, deck, line, accent] = ["ground", "deck", "line", "accent"].map(
    rgb,
  );
  const own = 0.16 + 1.05 * mix(0.6, level, awake(idle)) ** 2;
  const lit = own * (0.1 + 0.9 * lamp * lamp);
  const dim = line.map((n, i) => mix(n, accent[i], 0.2));
  const of = (face, rim) =>
    ground.map(
      (n, i) =>
        0.42 * n +
        deck[i] * lamp * (0.1 + 0.9 * lit * face) +
        dim[i] * 0.21 * lit * (0.06 * face + 1.1 * rim) +
        accent[i] * glow * (0.012 * face + 0.1 * rim),
    );
  return [of(1, 0), of(1, 1), of(0, 0)];
}

/**
 * What floors have in common with the ground, for every shader. It needs
 * p_idle, and p_lost: 0 alive, 1 without a connection and 2 alive again, or how
 * far that is.
 */
export const groundBreath = `
// Everything that moves by itself fades in with the clock and out before it
// wraps.
float awake() { return smoothstep(0.,.006,min(p_idle,1.-p_idle)); }
// One breath, from -1 to 1. The phase is a fixed map without a direction, so
// nothing travels. Floors breathe with the ground below them.
float groundSwell(vec2 p) {
  const float turn=6.2831853;
  float bend=2.3*sin(turn*dot(p,vec2(.017,.011)));
  float phase=1.5*sin(turn*dot(p,vec2(.071,-.037))+bend)+1.5*sin(turn*dot(p,vec2(.034,.067))-bend);
  return sin(turn*p_idle*${breaths.toFixed(1)}+phase);
}
// How dark and still a floor is while the connection is lost.
float groundLost() { return smoothstep(0.,.7,1.-abs(p_lost-1.)); }
`;
/** For fragment shaders. Needs spot, hash and pixelSpan as well. */
export const ground = (rgb) => `${groundBreath}
const float groundDepth=${groundDepth.toFixed(3)};
struct GroundTile {
  vec2 cell;
  float level;  // where it is in the breath, from 0 to 1
  float alive;  // 0 without a connection
  float fresh;  // life has just come back to it
  float dip;    // how deep it is while life passes, from 0 to 1
  vec3 shape;   // its face, its rim and the light inside of the rim
};
struct GroundHit {
  GroundTile near, far;  // the tile here, and what is seen beside it
  float wall;            // the front of a tile, brighter towards its top
};
// Where the camera looks on the ground, and how many cells its picture is high.
vec3 groundEye=vec3(0.,0.,1.);
// Life goes to the middle of the picture and comes back from there.
vec2 groundAlive(vec2 cell) {
  float to=p_lost;
  if(to<=0. || to>=2.) return vec2(1.,0.);
  bool back=to>1.;
  float wide=back?1.4:7.;
  float reach=1.45*groundEye.z;
  float away=length((cell+.5-groundEye.xy)*vec2(.78,1.))+1.2*(hash(cell+7.3)-.5);
  float inside=(reach+2.*wide)*abs(1.-to)-wide-away;
  return vec2(smoothstep(-wide,wide,inside),
    back?smoothstep(-1.,.4,inside)*exp(-.6*max(0.,inside))*(1.-.6*away/reach):0.);
}
float tileLevel(vec2 cell) {
  const float turn=6.2831853;
  float own=sin(turn*(p_idle*(9.+floor(7.*hash(cell+.5)))+hash(1.7*cell.yx+53.)));
  // Seen from far away it is calmer.
  float calm=1.-.55*smoothstep(18.,42.,groundEye.z);
  return mix(1.,.5+.4*calm*groundSwell(cell)+.1*own,awake());
}
GroundTile groundTile(vec2 cell) {
  vec2 life=groundAlive(cell);
  return GroundTile(cell,tileLevel(cell)*life.x,life.x,life.y,4.*life.x*(1.-life.x),vec3(0.));
}
// How much a point belongs to the face of its tile, to its rim and to the
// light inside of the rim. "q" is from the middle of the tile. Lines that are
// too fine to see fade with "near".
vec3 tileShape(vec2 q, vec2 pixel, vec2 near) {
  const float halfTile=${(tileSize / 2).toFixed(3)};
  vec2 px=(halfTile-abs(q))/pixel;
  vec2 cover=mix(vec2(1.),clamp(px+.5,0.,1.),near);
  vec2 stroke=clamp(1.1-abs(px-.45),0.,1.)*near;
  vec2 inner=near*exp(-.45*max(vec2(0.),px));
  float face=cover.x*cover.y;
  return vec3(face,max(stroke.x*cover.y,stroke.y*cover.x),face*(inner.x+inner.y));
}
// Tiles too small to tell apart melt into an even face.
vec2 tileNear(vec2 pixel) { return 1.-smoothstep(vec2(.15),vec2(.38),pixel); }
// Follows the view along "ray" down to the tiles, whose tops are up to
// groundDepth below the plane. It meets the tile here, or passes over its edge
// to the next one.
GroundHit groundHit(vec2 g, vec3 ray) {
  const float halfTile=${(tileSize / 2).toFixed(3)};
  vec2 pixel=pixelSpan(g), near=tileNear(pixel);
  vec2 run=ray.xz/max(.02,-ray.y);
  // Seen flat, a tile must not hide more than the next one.
  float deepest=min(groundDepth,.4/max(.001,max(abs(run.x),abs(run.y))))*min(near.x,near.y);
  GroundHit hit;
  hit.near=groundTile(floor(g));
  float sink=deepest*hit.near.dip;
  vec2 q=g+run*sink-hit.near.cell-.5;
  hit.near.shape=tileShape(q,pixel,near);
  hit.far=hit.near;
  hit.wall=0.;
  if(hit.near.shape.x<.999) {
    vec2 side=sign(q)*step(halfTile-.5*pixel,abs(q));
    side*=step(0.,side*run);
    if(side!=vec2(0.)) hit.far=groundTile(hit.near.cell+side);
    sink=deepest*hit.far.dip;
    vec2 from=g-hit.far.cell-.5;
    hit.far.shape=tileShape(from+run*sink,pixel,near)*step(.5,abs(side.x)+abs(side.y));
    vec2 enter=(-sign(run)*halfTile-from)/(abs(run)+.0001)*sign(run);
    float below=max(enter.x,enter.y)-sink;
    hit.wall=exp(-max(0.,below)*22.)*min(near.x,near.y);
  }
  return hit;
}
// Light on what is seen. "a" and "b" say how much reaches the two tiles.
vec3 groundLit(GroundHit hit, float a, float b, vec3 light, float face, float inner, float wall) {
  vec3 beside=hit.far.shape*b, here=hit.near.shape*a;
  float seen=beside.y+inner*beside.z+face*beside.x+wall*hit.wall*b*(1.-hit.far.shape.x);
  return light*(seen*(1.-hit.near.shape.x)+here.y+inner*here.z+face*here.x);
}
// How a tile shines by itself: the breath is only this light.
float groundOwn(GroundTile t) {
  float level=mix(.6,t.level,awake());
  return (.16+1.05*level*level)*mix(.3,1.,t.alive);
}
// The light the World carries along: it is where the camera looks.
float groundLamp(vec2 g) { return spot(length((g-groundEye.xy)*vec2(.78,1.)),1.1*groundEye.z); }
// "glow" is light from something that stands on the ground.
vec3 ground(vec2 g, vec3 ray, float glow) {
  GroundHit hit=groundHit(g,ray);
  float lamp=groundLamp(g), light=.1+.9*lamp*lamp;
  vec3 dim=mix(${rgb("line")},${rgb("accent")},.2);
  float a=groundOwn(hit.near)*light, b=groundOwn(hit.far)*light;
  vec3 c=${rgb("ground")}*.42;
  c+=${rgb("deck")}*lamp*(.1+.9*(hit.near.shape.x*a+(1.-hit.near.shape.x)*hit.far.shape.x*b));
  c+=groundLit(hit,a,b,dim*.21,.06,.1,.5);
  if(glow>0.) c+=${rgb("accent")}*glow*(.1*hit.near.shape.y+.012*hit.near.shape.x);
  float fresh=max(hit.near.fresh,hit.far.fresh);
  if(fresh>0.) {
    // White where it rises, and the color of the ground again as it cools.
    vec3 white=mix(mix(${rgb("line")},${rgb("accent")},.45),${rgb("text")},.75*smoothstep(.25,.8,fresh));
    vec3 lit=groundLit(hit,hit.near.fresh,hit.far.fresh,white*.72,.1,.1,.8);
    c+=lit;
    ippSetEmission(lit*.35);
  }
  return c;
}
`;
