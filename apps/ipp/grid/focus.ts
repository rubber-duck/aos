// Where the user is. One line of the user's light stands around the thing that
// has the focus, a little apart from it. It has the same shape around a floor,
// a tile, a block and a control. Under the pointer a thing rises, chosen it is
// filled and pressed it sinks, so the four never use the same sign.
import { basics, glsl, helpers, rgb } from "./shade.ts";
import type { Box, Edge, Material, Vec2, Vec3, Vec4 } from "./types.ts";
import type { End, Way } from "./ways.ts";

/** How far the line stands apart from a floor, in cells. */
export const apart = 0.12;
/** Half of its width, in cells. */
export const thin = 0.021;
/** How long the line and the camera take to another floor, in seconds. */
export const flightSeconds = 0.62;

const light = `
// How large a pixel is on a level or an upright plane, in cells.
float pixelOf() { return length(dFdx(v_position)); }
// Half of the line's width where a pixel is "px" large across it. Seen from the
// side it stays as wide as it would be from the front.
float broad(float wide, float px) { return wide/clamp(pixelOf()/px,.2,1.); }
// The line, "d" from its middle. Its glow lies flat beside it, so that two edges
// have the same at their corner and it fades out before the mesh ends.
vec2 focusLine(float d, float wide, float px) {
  return vec2(lineLight(d,broad(wide,px),px).x,lineLight(d,wide,px).y);
}
// The core of the line all the way around, between two corners. Its edges need
// not be equally wide, and each ends where the other one does.
float focusRing(vec2 p, vec2 low, vec2 high, float wide) {
  vec2 px=max(vec2(.0001),pixelSpan(p)), off=max(low-p,p-high);
  vec2 reach=max(vec2(broad(wide,px.x),broad(wide,px.y)),.5*px);
  vec2 inside=clamp((reach-off)/px+.5,0.,1.), hollow=clamp((-reach-off)/px+.5,0.,1.);
  return min(inside.x,inside.y)*(1.-min(hollow.x,hollow.y));
}`;

/**
 * The line around a floor, and its way to the next one. The mesh is the whole
 * way: around the first floor, down, over the ground, up and around the second
 * floor. Two numbers say which part of it is lit, so nothing but them moves.
 */
export const focusGlass = {
  parameters: {
    tint: "vec3",
    // The lit part, in cells along the way: its tail and its head.
    part: "vec2",
    // How much higher the first and the second floor stand.
    raises: "vec2",
    // How bright it is, and how much it is moving.
    level: "vec2",
    // Where it is around the first and the second floor: two corners.
    one: "vec4",
    two: "vec4",
  },
  vertex: `${basics}
void materialVertex() {
  vec3 p=a_position;
  p.y+=a_color.z<.25?p_raises.x:a_color.z>.75?p_raises.y:0.;
  gl_Position=u_mvp*vec4(p,1.);
  gl_Position.z-=.0004*gl_Position.w;
  v_position=(u_model*vec4(p,1.)).xyz;
  // The lanes of a color run from 0 to 1 only, see lineMesh.
  v_color=vec3(1024.*(a_color.x-.5),2.*a_color.y-1.,a_color.z);
  v_normal=vec3(0.,1.,0.);
  v_uv=p.xz;
  v_weight=0.;
}`,
  fragment: `${helpers}
${light}
vec4 materialFragment() {
  float s=v_color.x, d=abs(v_color.y);
  float px=max(.0001,pixelSpan(v_color.yy).x), along=max(.0001,pixelSpan(vec2(s)).x);
  float moving=p_level.y, behind=s-p_part.x, ahead=p_part.y-s;
  float lit=clamp(behind/along+1.,0.,1.)*clamp(ahead/along+1.,0.,1.);
  // The tail thins out while it is being pulled along.
  float wide=${glsl(thin)}*mix(1.,mix(.5,1.15,smoothstep(0.,5.,behind)),moving);
  vec2 line=focusLine(d,wide,px);
  // v_color.z is 0 around the first floor, 1 around the second one and in
  // between on the way from one to the other.
  if (v_color.z<.0001) line.x=focusRing(v_uv,p_one.xy,p_one.zw,wide);
  if (v_color.z>.9999) line.x=focusRing(v_uv,p_two.xy,p_two.zw,wide);
  line*=lit;
  float tip=moving*spot(ahead,.9)*lit;
  vec3 white=mix(p_tint,${rgb("text")},.6);
  vec3 c=mix(p_tint,white,.25*line.x+.6*tip);
  float level=p_level.x, glow=line.y*level*(1.+1.4*tip);
  float core=line.x*mix(.6,1.,level)*step(.001,level);
  if(neon()>0.) {
    // The camera makes the halo of a tube, and not the line itself.
    c=neonHue(p_tint);
    ippSetEmission(c*core*(9.*level+14.*tip));
    return vec4(c,min(1.,core));
  }
  ippSetEmission(c*(core*(.6*level*level+.9*tip)+.2*glow));
  return vec4(c,min(1.,core+glow));
}`,
} satisfies Material;

/** The same line around an upright face or a lying tile, between two corners. */
export const frameGlass = {
  parameters: {
    tint: "vec3",
    low: "vec3",
    high: "vec3",
    // How far it stands apart, and half of its width, in cells.
    edge: "vec2",
    shown: "f32",
  },
  // The mesh is a ring around one unit. Its place says which corner this is,
  // and its color on which side of the line.
  vertex: `${basics}
void materialVertex() {
  float side=2.*a_color.y-1.;
  vec2 corner=step(.5,a_position.xy), outer=2.*corner-1.;
  bool lying=p_high.y-p_low.y<.0001;
  vec2 low=lying?p_low.xz:p_low.xy, high=lying?p_high.xz:p_high.xy;
  vec2 at=mix(low,high,corner)+outer*(p_edge.x+side*12.*p_edge.y);
  vec3 p=lying?vec3(at.x,p_low.y,at.y):vec3(at,p_low.z);
  gl_Position=u_mvp*vec4(p,1.);
  // The foot of a block stands on a tile. The line around it lies in front.
  gl_Position.z-=(lying?.0004:.004)*gl_Position.w;
  v_position=(u_model*vec4(p,1.)).xyz;
  v_color=vec3(a_color.x,side*12.*p_edge.y,0.);
  v_normal=vec3(0.,1.,0.);
  v_uv=at;
  v_weight=0.;
}`,
  fragment: `${helpers}
${light}
vec4 materialFragment() {
  float px=max(.0001,pixelSpan(v_color.yy).x);
  bool lying=p_high.y-p_low.y<.0001;
  vec2 low=lying?p_low.xz:p_low.xy, high=lying?p_high.xz:p_high.xy;
  vec2 line=focusLine(abs(v_color.y),p_edge.y,px);
  line.x=focusRing(v_uv,low-p_edge.x,high+p_edge.x,p_edge.y);
  vec3 c=mix(p_tint,mix(p_tint,${rgb("text")},.6),.25*line.x);
  if(neon()>0.) {
    c=neonHue(p_tint);
    ippSetEmission(c*line.x*9.*p_shown);
    return vec4(c,line.x*min(1.,p_shown));
  }
  ippSetEmission(c*(.5*p_shown*line.x+.2*p_shown*line.y));
  return vec4(c,min(1.,line.x+line.y)*min(1.,p_shown));
}`,
} satisfies Material;

// ---- Meshes, in the IPPM format -------------------------------------------
// The lanes of a color must stay between 0 and 1. The first is the place on the
// way, in 1024ths of a cell around the middle, the second the side of the line
// and the third which floor it belongs to.
const half = 0.36;
const lane = (s: number) => s / 1024 + 0.5;
/** Its place, and then the three lanes of its color. */
type Corner = [...at: Vec3, s: number, v: number, on: number];
/** A piece of a line from `a` to `b`, which are [x, z, s]. */
type Piece = {
  a: Vec3;
  b: Vec3;
  x: number;
  z: number;
  long: number;
  start: number;
  end: number;
};
/** Two pieces that follow each other. */
type Joint = [last: Piece, next: Piece];

class Ribbon {
  vertices: number[] = [];
  indices: number[] = [];
  /** Four corners. It can be seen from both sides. */
  quad(...corners: [Corner, Corner, Corner, Corner]) {
    const first = this.vertices.length / 6;
    for (const [x, y, z, s, v, on] of corners)
      this.vertices.push(x, y, z, lane(s), 0.5 + v / 2, on);
    for (const i of [0, 1, 2, 0, 2, 3, 2, 1, 0, 3, 2, 0])
      this.indices.push(first + i);
  }
  /**
   * A level line through `points`, each [x, z, s], with mitred corners. Where a
   * closed one goes straight on, its cut leans as much as the edge does there
   * between its two corners. A door can be closer to a corner than the line is
   * wide, and a square cut would cross the one of the corner.
   */
  run(points: Vec3[], y: number, on: number, closed = false) {
    const n = points.length;
    const pieces = Array.from({ length: closed ? n : n - 1 }, (_, i): Piece => {
      const [a, b] = [points[i], points[(i + 1) % n]];
      const [x, z] = [b[0] - a[0], b[1] - a[1]];
      const long = Math.hypot(x, z) || 1;
      // How far the cuts at its start and its end lean along it.
      return { a, b, x: x / long, z: z / long, long, start: 0, end: 0 };
    });
    const joints = pieces
      .map((next, i) => [pieces.at(i - 1), next] as Joint)
      .slice(closed ? 0 : 1);
    const straight = ([last, next]: Joint) => last.x * next.x + last.z * next.z;
    for (const joint of joints) {
      const [last, next] = joint;
      // Where it turns back on itself its cut is square.
      if (straight(joint) < -0.999) continue;
      const lean = (last.x * next.z - last.z * next.x) / (1 + straight(joint));
      last.end = -lean;
      next.start = lean;
    }
    for (const joint of closed ? joints : []) {
      const [last, next] = joint;
      if (straight(joint) < 0.999) continue;
      const k = last.long / (last.long + next.long);
      last.end = next.start = last.start * (1 - k) + next.end * k;
    }
    for (const { a, b, x, z, start, end } of pieces) {
      const corner = ([px, pz, s]: Vec3, lean: number, v: number): Corner => {
        return [px + (x * lean - z) * v, y, pz + (z * lean + x) * v, s, v, on];
      };
      this.quad(
        corner(a, start, -half),
        corner(a, start, half),
        corner(b, end, half),
        corner(b, end, -half),
      );
    }
  }
  bytes() {
    const { vertices, indices } = this;
    const body = 16 + 4 * vertices.length;
    const bytes = new Uint8Array(body + 2 * indices.length);
    const view = new DataView(bytes.buffer);
    for (const [i, n] of [
      0x4d505049,
      1,
      vertices.length / 6,
      indices.length,
    ].entries())
      view.setUint32(4 * i, n, true);
    for (const [i, n] of vertices.entries())
      view.setFloat32(16 + 4 * i, n, true);
    for (const [i, n] of indices.entries())
      view.setUint16(body + 2 * i, n, true);
    return bytes;
  }
}

const out: Record<Edge, Vec2> = {
  front: [0, 1],
  back: [0, -1],
  right: [1, 0],
  left: [-1, 0],
};
/** The two corners between which the line of a floor is, as x, z, x and z. */
const ringOf = ({ at, size }: Box): Vec4 => [
  at[0] - apart,
  at[2] - apart,
  at[0] + size[0] + apart,
  at[2] + size[2] + apart,
];
/** The points of a floor's line from its `port`, once around, and half its length. */
function around({ at, size }: Box, port: Pick<End, "edge" | "offset">) {
  const [x0, z0, x1, z1] = ringOf({ at, size });
  const corners: Vec2[] = [
    [x0, z0],
    [x1, z0],
    [x1, z1],
    [x0, z1],
  ];
  const edge = { back: 0, right: 1, front: 2, left: 3 }[port.edge];
  const [nx, nz] = out[port.edge];
  const start: Vec2 = nx
    ? [nx > 0 ? x1 : x0, at[2] + port.offset]
    : [at[0] + port.offset, nz > 0 ? z1 : z0];
  const loop = [
    start,
    ...[1, 2, 3, 4].map((i) => corners[(edge + i) % 4]),
    start,
  ];
  let t = 0;
  const points = loop.map((p, i): Vec3 => {
    if (i) t += Math.hypot(p[0] - loop[i - 1][0], p[1] - loop[i - 1][1]);
    return [...p, t];
  });
  const middle = t / 2;
  // The point across from the port, where the two ends meet.
  const i = points.findIndex((p) => p[2] > middle);
  const [a, b] = [points[i - 1], points[i]];
  const k = (middle - a[2]) / (b[2] - a[2]);
  points.splice(i, 0, [
    a[0] + (b[0] - a[0]) * k,
    a[1] + (b[1] - a[1]) * k,
    middle,
  ]);
  return {
    start,
    half: middle,
    points: points
      .slice(0, -1)
      .map(([x, z, t]): Vec3 => [x, z, Math.min(t, 2 * middle - t)]),
  };
}

const ground = 0.012;
type LineMesh = {
  bytes: Uint8Array<ArrayBuffer>;
  first: number;
  length: number;
  second: number;
  one: Vec4;
  two: Vec4;
};
/**
 * The mesh of the line around the floor `from`, and on to the floor `to` along
 * `way`, which has the shape that ways.ts gives it. Both floors are bounds. The
 * line is around the first floor from -`first` to 0 and around the second one
 * from `length` to `length + second`. `one` and `two` are where these are.
 */
export function lineMesh(from: Box): LineMesh;
export function lineMesh(from: Box, to: Box, way: Way): LineMesh;
export function lineMesh(from: Box, to?: Box, way?: Way): LineMesh {
  const ribbon = new Ribbon();
  const top = ({ at, size }: Box) => at[1] + size[1];
  const one = around(from, way?.start ?? { edge: "front", offset: 0 });
  ribbon.run(
    one.points.map(([x, z, s]) => [x, z, -s]),
    top(from),
    0,
    true,
  );
  const rings = { one: ringOf(from), two: ringOf(to ?? from) };
  if (!to || !way)
    return {
      bytes: ribbon.bytes(),
      first: one.half,
      length: 0,
      second: 0,
      ...rings,
    };
  const two = around(to, way.end);
  // Down the side of the first floor, over the ground and up the second.
  const { alongZ, turn, aside, last, left, right } = way;
  const at = (main: number, side: number): Vec2 =>
    alongZ ? [side, main] : [main, side];
  const legs = [
    one.start,
    at(turn, left),
    at(turn, aside),
    at(last, aside),
    at(last, right),
    two.start,
  ].filter(
    (p, i, all) =>
      !i || Math.hypot(p[0] - all[i - 1][0], p[1] - all[i - 1][1]) > 0.001,
  );
  let s = top(from) - ground;
  const run = legs.map((p, i): Vec3 => {
    if (i) s += Math.hypot(p[0] - legs[i - 1][0], p[1] - legs[i - 1][1]);
    return [...p, s];
  });
  const fall = (
    at: Vec2,
    edge: Edge,
    high: number,
    [low, up]: Vec2,
    on: number,
  ) => {
    const [nx, nz] = out[edge];
    const end = (v: number, y: number, s: number, on: number): Corner => [
      at[0] + nz * v,
      y,
      at[1] + nx * v,
      s,
      v,
      on,
    ];
    ribbon.quad(
      end(-half, ground, low, 0.5),
      end(half, ground, low, 0.5),
      end(half, high, up, on),
      end(-half, high, up, on),
    );
  };
  fall(one.start, way.start.edge, top(from), [run[0][2], 0], 0);
  ribbon.run(run, ground, 0.5);
  const length = s + top(to) - ground;
  fall(two.start, way.end.edge, top(to), [s, length], 1);
  ribbon.run(
    two.points.map(([x, z, t]) => [x, z, length + t]),
    top(to),
    1,
    true,
  );
  return {
    bytes: ribbon.bytes(),
    first: one.half,
    length,
    second: two.half,
    ...rings,
  };
}

/** The ring that `frameGlass` stretches between two corners. */
export function frameMesh() {
  const ribbon = new Ribbon();
  const corners: Vec2[] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  // IPP refuses a mesh without any area.
  const outer = (corner: Vec2) => corner.map((n) => 1.2 * n - 0.1) as Vec2;
  corners.forEach((a, i) => {
    const b = corners[(i + 1) % 4];
    ribbon.quad(
      [...a, 0, 0, -1, 0],
      [...b, 0, 0, -1, 0],
      [...outer(b), 0, 0, 1, 0],
      [...outer(a), 0, 0, 1, 0],
    );
  });
  return ribbon.bytes();
}

/** One flat unit. */
export function unitMesh() {
  const ribbon = new Ribbon();
  ribbon.quad(
    [0, 0, 1, 0, 0, 0],
    [1, 0, 1, 0, 0, 0],
    [1, 0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0, 0],
  );
  return ribbon.bytes();
}

/**
 * Where the tail and the head of the line are when, as keys [seconds, value].
 * The head leaves at once and is there before the camera. The tail follows, and
 * the line closes when the camera arrives.
 */
export function flightKeys({
  first,
  length,
  second,
}: Pick<LineMesh, "first" | "length" | "second">) {
  const total = first + length + second;
  const at = (k: number) => Math.min(1, Math.max(0, k));
  const steps = 24;
  const keys = Array.from({ length: steps + 1 }, (_, i): Vec3 => {
    const t = i / steps;
    const [h, l] = [at(t / 0.8), at((t - 0.04) / 0.96)];
    const head = (length + second) * (1 - (1 - h) ** 2.1);
    const tail = -first + (first + length) * (l * l * (3 - 2 * l)) ** 0.9;
    return [flightSeconds * t, tail, i === steps ? total : head];
  });
  return {
    tail: keys.map(([t, tail]): Vec2 => [t, tail]),
    head: keys.map(([t, , head]): Vec2 => [t, head]),
  };
}
