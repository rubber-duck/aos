// The life of a floor. It opens from the place where a light arrives, one tile
// after the other, and it closes to the place where its light leaves. When it
// grows or shrinks, only the tiles at stake move. Everything runs on IPP's
// clock, so a busy actor cannot stall it.
//
// One rectangle and one clip describe all of it: what is inside `arrivalRoom`
// stands, and every other tile comes or goes by its distance from it.
//
//   opens    the rectangle is the point where the light arrives
//   grows    it is the floor as it was
//   shrinks  it is the floor as it will be, and the clip runs backwards
//   closes   it is the point where the light leaves, and the clip runs backwards
//
// appear        the clip, from 0 to 1. A floor that stands has 1
// arrivalRoom   x0 z0 x1 z1 of the rectangle, in cells from the middle
// arrivalTimes  the seconds that `appear` stands for (negative: the tiles
//               leave), when the first tile starts, and the seconds between two
//               tiles along X and Z. See `ended` for a clip that is over
// arrivalLight  the light it is made of: that of an agent or of the user
// broken        how far a floor is broken whose application ended by itself
import { seconds, travel } from "../web/language.mjs";
import { glsl } from "./shade.ts";
import type { Edge, Parameters, Rect, Size, Vec2, Vec4 } from "./types.ts";

/** How long a tile takes to get into its place, and its light to cool. */
export const rise = seconds.settle;
export const settle = 0.2;
/** How long a cell shows on the ground before its tile rises. */
const shows = seconds.touch;
/** One tile after the other. */
const apart = 0.045;
/** Across the way of the light the wave runs faster, by this. */
const slant = 0.55;
/** How long the light needs along the edge of a floor. */
const drop = 0.08;
/** How much faster something goes than it comes. */
export const leaving = 1.7;
/** How long the pieces of a broken floor fall. */
export const breakSeconds = 0.9;
/** How long what stands on a floor takes to unfold and to fold up. */
export const unfoldSeconds = 0.34;
export const foldSeconds = 0.2;
/** How long a panel takes to fade in where nothing can unfold. */
export const fadeSeconds = 0.45;

/** What a clip of a floor needs, and when what is over. */
export type Life = {
  room: Vec4;
  times: Vec4;
  seconds: number;
  /**
   * When every tile under a part of the floor has locked, in seconds. `rect`
   * is x, z, width and depth in cells from the back left corner.
   */
  locked(rect?: Vec4): number;
};
/** Where a way ends, from the middle of its floor. */
type Place = { edge: Edge; offset: number };

const sum = (a: Vec2, b: Vec2) => a[0] * b[0] + a[1] * b[1];
const times = ([x, z]: Vec2, n: number): Vec2 => [x * n, z * n];
// How far a cell is outside of a rectangle, along X and Z.
const outside = ([x0, z0, x1, z1]: Vec4, [x, z]: Vec2): Vec2 => [
  Math.max(0, x0 - x, x - x1),
  Math.max(0, z0 - z, z - z1),
];
function farthest(room: Vec4, { width, depth }: Size, pace: Vec2) {
  const [x, z] = [(width - 1) / 2, (depth - 1) / 2];
  const corners: Vec2[] = [
    [-x, -z],
    [x, -z],
    [-x, z],
    [x, z],
  ];
  return Math.max(...corners.map((c) => sum(outside(room, c), pace)));
}

function plan(area: Size, room: Vec4, pace: Vec2, start: number): Life {
  const last = start + farthest(room, area, pace);
  return {
    room,
    times: [last + rise + settle, start, ...pace],
    seconds: last + rise + settle,
    locked([x, z, width, depth] = [0, 0, area.width, area.depth]) {
      const left = x - area.width / 2,
        back = z - area.depth / 2;
      const away = [0.5, width - 0.5].flatMap((a) =>
        [0.5, depth - 0.5].map((b) =>
          sum(outside(room, [left + a, back + b]), pace),
        ),
      );
      return start + Math.max(...away) + 0.9 * rise;
    },
  };
}

// How long a floor may take, from the light that leaves its owner to the last
// tile. The wave slows down with distance, so a large one is not much slower.
const allSeconds = ({ width, depth }: Size) => {
  const [long, short] = [Math.max(width, depth), Math.min(width, depth)];
  return 0.82 + 0.23 * Math.sqrt((long - 1 + slant * (short - 1)) / 2);
};
/**
 * A floor opens at the place `entry` of its edge, in cells from its middle. The
 * light needs `length` cells to get there and runs along Z at the end if
 * `alongZ`. It and the wave share one time: they hurry if the owner is far
 * away, and never make it longer.
 */
export function opening(area: Size, entry: Vec2, length = 0, alongZ = true) {
  const room: Vec4 = [...entry, ...entry];
  const weights: Vec2 = alongZ ? [slant, 1] : [1, slant];
  const far = Math.max(farthest(room, area, weights), 0.001);
  const spare = allSeconds(area) - rise - settle;
  const wanted = (length ? drop + length / travel : 0) + shows;
  const start = Math.min(wanted, Math.max(0.55 * spare, spare - far * apart));
  const step = Math.min(apart, (spare - start) / far);
  return {
    ...plan(area, room, times(weights, step), start),
    /** When the light is there, and the first cell shows. */
    arrives: start - shows,
  };
}
/** `area` grows out of the floor `before`, or shrinks to it with `leaves`. */
export function changing(area: Rect, before: Rect, leaves = false): Life {
  const x = before.x - area.x - area.width / 2,
    z = before.z - area.z - area.depth / 2;
  const room: Vec4 = [x, z, x + before.width, z + before.depth];
  const own = plan(area, room, [0.075, 0.075], shows);
  return leaves ? backwards(own) : own;
}
/** A floor closes to the place `entry` where its light leaves. */
export function closing(area: Size, entry: Vec2, alongZ = true) {
  const room: Vec4 = [...entry, ...entry];
  const weights: Vec2 = alongZ ? [slant, 1] : [1, slant];
  const step = Math.min(
    apart,
    0.42 / Math.max(farthest(room, area, weights), 0.001),
  );
  return backwards(plan(area, room, times(weights, step), shows));
}
// It starts where every tile is still in its place, and leaves faster.
function backwards(own: Life) {
  const all = own.seconds - settle;
  const [, ...rest] = own.times;
  const back: Vec4 = [-all, ...rest];
  return {
    ...own,
    times: back,
    seconds: all / leaving,
    /** When the last tile is in the ground. */
    gone: (all - shows) / leaving,
  };
}
/** The place on the edge of an Area where a way ends, from its middle. */
export function entryOf({ width, depth }: Size, { edge, offset }: Place): Vec2 {
  const [x, z] = [width / 2, depth / 2];
  const places: Record<Edge, Vec2> = {
    left: [-x, offset - z],
    right: [x, offset - z],
    back: [offset - x, -z],
    front: [offset - x, z],
  };
  return places[edge];
}
/** How long the floor of an `area` takes to build up, in seconds. */
export const buildSeconds = (area: Size) =>
  opening(area, [0, area.depth / 2]).seconds;

/** How long a floor takes to grow out of the smaller one `before`, in seconds. */
export const growSeconds = (area: Rect, before: Rect) =>
  changing(area, before).seconds;

/**
 * When the floor under an application's World is finished, in milliseconds
 * as Date.now() counts them. openArea in @ipp/area fills this in.
 */
export const floors = new WeakMap<object, number>();

/** Seconds until the floor under `world` is finished. 0 when it is, or if there is none. */
export function untilBuilt(world: object) {
  const left = ((floors.get(world) ?? 0) - Date.now()) / 1000;
  return Math.min(3, Math.max(0, left));
}

/**
 * How long a clip lasts that needs `seconds`: at most a thousandth longer, and
 * a number that stays the same in 32 bits. IPP keeps the time a clip is
 * measured from in 32 bits. Rounded up past the end, it would refuse the clip.
 */
export const clipSeconds = (seconds: number) =>
  Math.ceil(seconds * 1024) / 1024;

export const arrivalParameters = {
  appear: "f32",
  arrivalRoom: "vec4",
  arrivalTimes: "vec4",
} satisfies Parameters;
// Longer than any clip.
const gone = 4096;
/**
 * The times when the clip is over, for a floor that stands or, with `leaves`,
 * is gone. They say it without the clip, because that takes what it has done to
 * `appear` along when it goes.
 */
export const ended = (leaves: boolean): Vec4 => [
  leaves ? -2 * gone : 0,
  0,
  0,
  0,
];

/** The age of a tile, for all shaders that take part. */
export const arrivalClock = `
const float arrivalShows=${glsl(shows)}, arrivalRise=${glsl(rise)}, arrivalSettle=${glsl(settle)};
float arrivalNow() {
  float all=abs(p_arrivalTimes.x);
  return all<=0.?1.:(all>${glsl(gone)}?0.:p_appear);
}
bool arrived() { return arrivalNow()>.9999; }
bool arrivalLeaves() { return p_arrivalTimes.x<0.; }
// How far a point is outside of what stands already, along X and Z.
vec2 arrivalAway(vec2 p) {
  return max(vec2(0.),max(p_arrivalRoom.xy-p,p-p_arrivalRoom.zw));
}
// The seconds since the tile at a point started. One that stands is old.
float arrivalAge(vec2 p) {
  vec2 away=arrivalAway(p);
  if(arrived() || away.x+away.y<=0.) return 1000.;
  return arrivalNow()*abs(p_arrivalTimes.x)-p_arrivalTimes.y-dot(away,p_arrivalTimes.zw);
}
`;

/** Moves one tile. For the vertex shader, after everything else. */
export const arrivalTile = `
void arrivalTile(inout Tile t, vec2 middle, vec2 size, float under) {
  float top=under+p_dimensions.y+.02;
  float age=arrivalAge(middle);
  if(age<=0.) { t.hidden=true; return; }
  if(age<arrivalRise+arrivalSettle) {
    float k=clamp(age/arrivalRise,0.,1.), home=smoothstep(.55,1.,k);
    // It leaves the ground, passes its place a little and locks in. On the way
    // back it does not rise once more, it only lets go.
    float over=arrivalLeaves()?0.:.24*sin(3.14159265*smoothstep(.3,1.,k));
    t.lift=t.lift*home+over-top*pow(1.-k,3.);
    t.post*=home;
    t.size=mix(.8,t.size,home);
    t.shine.rim*=home;
    t.shine.face*=home;
    // It glows while it moves and flashes as it locks in. One that goes takes
    // only a little light along.
    float since=age-arrivalRise, hot=1.-smoothstep(0.,arrivalSettle,since);
    float flash=hot*hot*smoothstep(-.25*arrivalRise,0.,since);
    if(arrivalLeaves()) shine(t.shine,p_arrivalLight,steadyLight*(1.-smoothstep(.55,1.,k)),.2);
    else shine(t.shine,p_arrivalLight,hot*mix(steadyLight,1.2*freshLight,flash),.25);
  }
  if(p_broken>0.) {
    // Nobody closed it, so it stays. About one in three of its tiles drops out
    // of its row, from the middle to the edge. The others only give way.
    float one=tileSeed(1.3*middle+7.), two=tileSeed(2.1*middle.yx+19.);
    float far=length(middle/max(size,vec2(1.)))*1.414;
    float since=p_broken*${glsl(breakSeconds)}-.22*far-.12*one;
    float k=clamp(since/.26,0.,1.), out_=step(.62,two);
    float bounce=1.-.12*sin(3.14159265*clamp((since-.26)/.2,0.,1.));
    float flash=k*exp(-3.2*max(0.,since-.2));
    t.shine.rim*=1.-k;
    t.shine.face*=1.-k;
    t.post*=1.-k;
    t.calm=1.;
    if(out_>.5) breakTile(t,k*k*bounce,k*mix(steadyLight*(.6+.4*one),1.4*freshLight,flash));
    else t.lift-=(.04+.09*one)*k*k*bounce;
    t.empty=max(t.empty,.75*k);
    t.lift=max(t.lift,.08-top);
  }
}
`;

/** What the ground shows of it. Needs ground.mjs. */
export const arrivalGround = `
// The outlines on the ground before a tile rises. "p" is a point of a floor of
// "size", from its middle.
float arrivalOutline(vec2 p, vec2 size, float halfTile, vec2 span) {
  vec2 cell=clamp(floor(p+.5*size),vec2(0.),size-1.)+.5-.5*size;
  float age=arrivalAge(cell);
  if(age>=1000.) return 0.;
  vec2 from=abs(p-cell);
  float open=clamp(1.+age/arrivalShows,0.,1.);
  float side=halfTile*(1.-pow(1.-open,3.));
  vec2 line=(abs(from-side)-.012)/span;
  vec2 within=step(from,vec2(side)+span);
  float glow=max(clamp(1.5-line.x,0.,1.)*within.y,clamp(1.5-line.y,0.,1.)*within.x);
  glow+=.16*step(max(from.x,from.y),side);
  glow*=step(.0001,open);
  return arrivalLeaves()
    ?.55*glow*(1.-smoothstep(.1*arrivalRise,.7*arrivalRise,age))
    :glow*(1.-smoothstep(.5*arrivalRise,arrivalRise+.8*arrivalSettle,age));
}
// How much of a floor is there at a point below it or beside it.
float arrivalThere(vec2 p, vec2 size) {
  return smoothstep(.2*arrivalRise,arrivalRise+.5*arrivalSettle,arrivalAge(clamp(p,-.5*size,.5*size)));
}
`;
