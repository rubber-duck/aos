// The ground of the World: flat tiles without end under every application,
// each exactly as large as a cube of a floor and right below it. Calm light
// keeps them alive: a slow swell in patches, packets that run in the gaps, a
// ring from the middle now and then, and tiles that glint.
//
// `ground` returns GLSL. The glass shader draws the World with it, and so does
// the native client's loading screen. Both supply spot, hash and p_idle. The
// browser's loading screen has only a 2D canvas, so the functions below give it
// the same tiles from the same numbers.
//
// Every rate counts whole turns of p_idle, so its loop has no seam. With
// reduced motion p_idle stays 0, which leaves the plain tiles.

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

const tail = 5.5,
  gap = 72;
const turn = 2 * Math.PI;
const fract = (n) => n - Math.floor(n);
const clamp = (n) => Math.max(0, Math.min(1, n));
const hash = (x, z) => fract(52.982 * fract(x * 0.06711056 + z * 0.00583715));
/** How bright the tile at a cell is, from 0 to 1. `idle` is p_idle. */
export function tileLevel(x, z, idle) {
  const near = clamp(Math.min(idle, 1 - idle) / 0.006);
  const alive = near * near * (3 - 2 * near);
  const swell =
    Math.sin(turn * (idle * 18 - 0.11 * x - 0.07 * z)) *
    Math.sin(turn * (idle * 5 + 0.045 * x - 0.083 * z));
  const seed = hash(x + 0.5, z + 0.5);
  const own = Math.sin(
    turn *
      (idle * (13 + Math.floor(7 * seed)) + hash(1.7 * z + 53, 1.7 * x + 53)),
  );
  return (0.6 + (0.5 + 0.3 * swell + 0.2 * own - 0.6) * alive) ** 2;
}
/** How much light the middle of the World sheds on a cell. */
export const poolAt = (x, z) => Math.exp(-((0.78 * x) ** 2 + z * z) / 21 ** 2);
/**
 * The face and the rim of a tile, as linear light. `rgb` gives the linear
 * channels of a palette color, `ring` is the strength of a passing wave.
 */
export function tileColors(rgb, level, pool, ring = 0) {
  const [ground, deck, line, accent] = ["ground", "deck", "line", "accent"].map(
    rgb,
  );
  const light = 0.1 + 0.9 * pool * pool;
  const face = ground.map(
    (n, i) =>
      0.47 * n +
      (deck[i] * (0.12 + 0.5 * level) + 0.05 * line[i] * level) * pool +
      0.012 * ring * accent[i],
  );
  const rim = face.map((n, i) => {
    const color = line[i] + 0.25 * (accent[i] - line[i]);
    const bright = 0.19 * (0.3 + 1.1 * level) + 0.022 * level;
    return n + color * bright * light + 0.1 * ring * accent[i];
  });
  return [face, rim];
}
/**
 * The head of the packet on a line and the way it runs, if there is one now.
 * Its tail is `packetTail` cells long. See `packet` below.
 */
export function packetOn(line, idle) {
  if (!idle) return;
  const seed = hash(line, line * 0.37 + 11);
  const way = (((line % 2) + 2) % 2) * 2 - 1;
  const trips = 7 + Math.floor(seed * 6);
  const place = idle * trips + seed * 7.31;
  const nearest = Math.round(place);
  if (hash((nearest % trips) * 3.7 + line, seed * 29) < 0.7) return;
  return { at: way * gap * (place - nearest), way };
}
export const packetTail = tail;
export const ground = (rgb) => `
// The packet on the line nearest to a point, which lies along this line and
// across all of them. It also climbs whatever stands on its line, at the same
// speed. "dark" is the part of the trips that stay dark, so that the lines
// never march in step. Returns the light of the packet and of its head.
vec2 packet(float along, float across, float climb, float dark) {
  const float gap=${gap.toFixed(1)}, tail=${tail.toFixed(1)};
  float line=floor(across+.5);
  float seed=hash(vec2(line,line*.37+11.));
  float way=mod(line,2.)*2.-1.;
  // One packet per gap and trip. It covers a gap in 10 to 18 seconds.
  float trips=7.+floor(seed*6.);
  float place=p_idle*trips+seed*7.31-(way*along+climb)/gap;
  float trip=mod(floor(place),trips);
  float behind=fract(place)*gap;
  float sent=step(dark,hash(vec2(trip*3.7+line,seed*29.)));
  float fade=max(0.,1.-behind/tail);
  float head=max(0.,1.-behind*1.6)*smoothstep(0.,.12,behind);
  return sent*vec2(.62*fade*fade+head,head);
}
// Everything that moves fades in with the clock and out before it wraps.
float awake() {
  return smoothstep(0.,.006,min(p_idle,1.-p_idle));
}
// The cubes bob in this swell. The ground shows it as light. A second, slower
// wave breaks its fronts into patches.
float tileLevel(vec2 tile) {
  const float turn=6.2831853;
  float swell=sin(turn*(p_idle*18.-dot(tile,vec2(.11,.07))))
    *sin(turn*(p_idle*5.+dot(tile,vec2(.045,-.083))));
  float own=sin(turn*(p_idle*(13.+floor(7.*hash(tile+.5)))+hash(1.7*tile.yx+53.)));
  float level=mix(.6,.5+.3*swell+.2*own,awake());
  return level*level;
}
// How much a point belongs to the face of its tile, to its rim and to the
// light inside of the rim. Lines that are too fine to see fade with "near".
vec3 tileShape(vec2 g, vec2 pixel, vec2 near) {
  const float halfTile=${(tileSize / 2).toFixed(3)};
  vec2 px=(halfTile-abs(g-floor(g)-.5))/pixel;
  vec2 cover=mix(vec2(1.),clamp(px+.5,0.,1.),near);
  float face=cover.x*cover.y;
  vec2 stroke=clamp(1.1-abs(px-.45),0.,1.)*near;
  vec2 inner=near*exp(-.45*max(vec2(0.),px));
  return vec3(face,max(stroke.x*cover.y,stroke.y*cover.x),face*(inner.x+inner.y));
}
// "glow" is light from elsewhere that passes over the tiles.
vec3 ground(vec2 g, float glow) {
  const float turn=6.2831853;
  vec2 tile=floor(g);
  vec2 q=abs(g-tile-.5);
  float distance=length(g*vec2(.78,1.));
  float pool=spot(distance,21.);
  vec2 dx=dFdx(g),dy=dFdy(g);
  vec2 pixel=max(vec2(.00001),sqrt(dx*dx+dy*dy));
  // Tiles too small to tell apart melt into an even face.
  vec2 near=1.-smoothstep(vec2(.15),vec2(.38),pixel);
  float alive=awake();
  float seed=hash(tile+.5);
  float level=tileLevel(tile);
  vec3 shape=tileShape(g,pixel,near);
  float face=shape.x,rim=shape.y,halo=shape.z;
  float light=.1+.9*pool*pool;
  vec3 c=${rgb("ground")}*.47;
  c+=(${rgb("deck")}*(.12+.5*level)+${rgb("line")}*.05*level)*face*pool;
  c+=mix(${rgb("line")},${rgb("accent")},.25)*(.19*(.3+1.1*level)*rim+.022*level*halo)*light;
  c+=${rgb("accent")}*glow*(.1*rim+.012*face);
  if(alive>0.) {
    // A ring every 16 seconds. It is gone well before the next one starts.
    float age=fract(p_idle*8.+.86)*16.;
    float edge=abs(distance-age*6.);
    if(edge<6. && age<8.) {
      float ring=spot(edge,2.6)*exp(-age*.42)*smoothstep(0.,.5,age)*alive;
      c+=${rgb("accent")}*ring*(.1*rim+.012*face);
    }
    // Few pixels are in a gap or in a chosen tile. Only those pay for more.
    vec2 gap=clamp(1.-(.5-q-.03)/pixel,0.,1.)*near;
    vec2 run=vec2(0.);
    if(gap.y>0.) run+=gap.y*packet(g.x,g.y,0.,.7);
    if(gap.x>0.) run+=gap.x*packet(g.y,g.x,0.,.7);
    run*=alive*(.03+.97*pool);
    c+=${rgb("accent")}*.34*run.x+${rgb("text")}*.3*run.y;
    ippSetEmission(${rgb("accent")}*.5*run.y);
    if(seed>.76) {
      float when=fract(p_idle*5.+seed*113.7)*25.6;
      float glint=smoothstep(0.,.35,when)*(1.-smoothstep(.35,1.6,when));
      c+=${rgb("accent")}*(.02*face+.08*rim)*glint*alive*(.1+.9*pool);
    }
  }
  return c;
}`;
