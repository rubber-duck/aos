// How the figures on the blocks of a graph move. A figure is still, like all
// matter, until its node is in a state that says something happens:
//
//   busy       its own parts move, and a light climbs all of it
//   attention  it rises off its block and breathes there
//   done       it hops once
//   error      it is still, and its block has sunk
//
// Parts go up and down or along the grid, from one place to the next like the
// tiles of a floor. A wheel clicks on by an eighth, so it always comes to rest as
// it was. Only what turns in reality does: a wheel, a hand of a clock, a needle.
//
// Everything runs on `idle`, one number that a clip of IPP drives, and fades in
// with the light of the state. Without it a figure is as it was drawn. That is
// also what is left without a connection and with reduced motion.
//
// The mesh says for each corner which of these ways its part moves, and what
// that needs to know. It has that in what is left of two of its color lanes.
import { idleSeconds } from "../web/ground.mjs";
import { faceLanes } from "./diagram-mesh.ts";
import { glsl } from "./shade.ts";
import type { Vec2 } from "./types.ts";
import { claimed } from "./work.ts";

export const moves = {
  still: 0,
  /** Lights up when it is its turn, which is `by` later than the first one. */
  light: 1,
  /** Hops when it is its turn. */
  hop: 2,
  /** Comes out to the front when it is its turn. */
  slide: 3,
  /** Rises from what is below, the more the higher `by` is. */
  spread: 4,
  /** Gets lower and higher around the height of `at`, `by` later. */
  play: 5,
  /** Goes on to the right by `by`, where the next one was. `at` is its middle. */
  advance: 6,
  /** Falls by `by` and comes back at the top. `at` is its middle. */
  drop: 7,
  /** Is a wheel around `at`, seen from the front. It clicks on by an eighth. */
  turn: 8,
  /** Is the hand of a clock around `at`. It goes all the way round in eighths. */
  hand: 9,
  /** Is a needle around `at`. It swings by up to `by` of a quarter to each side. */
  swing: 10,
  /** Goes from side to side by `by`. */
  sway: 11,
  /** An eye with its middle at `at`. It looks around and blinks. */
  look: 12,
};
/** `by` of a way that needs a measure, in cells of the lattice. */
export const cells = (n: number) => n / 4;

// The place of a motion is exact to a quarter of a cell.
const wayBits = 65536;
/** What the lanes say about a way to move. */
export function packed(way: number, [x, y]: Vec2 = [0, 0], by = 0) {
  const lane = (n: number) => Math.min(63, Math.max(0, Math.round(n)));
  const place = 64 * lane(4 * (x + 8)) + lane(4 * y);
  return { way: (4096 * way + place) / wayBits, by: lane(64 * by) / 64 };
}

const is = (name: keyof typeof moves) => `way==${glsl(moves[name])}`;
// All rates count whole turns of `idle`, so that its loop has no seam.
const rounds = (seconds: number) => glsl(Math.round(idleSeconds / seconds));
/**
 * For the vertex shader. `figureMove` takes a point of a figure in cells of the
 * lattice, from the middle of its foot, and gives the light that its part has.
 */
export const figureMotion = `
const float turn_=6.2831853;
// What the lanes of a corner say, see motion.ts.
float faceIn(float lane) { return floor(lane*${glsl(faceLanes)}+.00001); }
vec4 moveIn(vec3 lanes) {
  float code=floor(fract(lanes.z*${glsl(faceLanes)})*${glsl(wayBits)}+.5), place=mod(code,4096.);
  return vec4(floor(code/4096.),.25*floor(place/64.)-8.,.25*mod(place,64.),fract(lanes.y*128.));
}
float toneIn(float lane) { return floor(lane*128.)/127.; }
// Each in turn: it starts quickly and calms down.
float beat(float later) {
  float at=fract(p_idle*${rounds(2.13)}-later);
  return smoothstep(0.,.13,at)*(1.-smoothstep(.13,.5,at));
}
// From one place to the next, with a rest at each of them.
float pace(float seconds_) { return smoothstep(.35,.9,fract(p_idle*seconds_)); }
float figureMove(inout vec3 p, vec4 move) {
  float alive=awake()*(1.-groundLost());
  float works=alive*smoothstep(0.,${glsl(0.9 * claimed)},p_states.x);
  float way=move.x, by=move.w, far=4.*by, light=0.;
  vec2 from=p.xy-move.yz;
  if(${is("light")}) {
    light=beat(by);
  } else if(${is("hop")}) {
    light=beat(by);
    p.y+=.8*light*works;
  } else if(${is("slide")}) {
    light=beat(by);
    p.z+=1.1*light*works;
  } else if(${is("spread")}) {
    p.y+=1.1*by*(.5-.5*cos(turn_*p_idle*${rounds(3.2)}))*works;
    light=beat(.6*by);
  } else if(${is("play")}) {
    float at=.7+.3*sin(turn_*(p_idle*${rounds(1.2)}+by))*sin(turn_*(p_idle*${rounds(3.1)}+2.*by));
    p.y=move.z+from.y*mix(1.,at,works);
  } else if(${is("advance")}) {
    // The last one goes as the next one comes.
    float x=move.y+far*works*pace(${rounds(1.6)});
    float size=1.-smoothstep(3.9,5.6,abs(x));
    p=vec3(x,move.z,0.)+vec3(from,p.z)*size*step(.2,size);
  } else if(${is("drop")}) {
    float at=fract(p_idle*${rounds(1.5)}+.37*move.y);
    float there=mix(1.,smoothstep(0.,.2,at)*(1.-smoothstep(.75,1.,at)),works);
    p.xy=move.yz+from*there;
    p.y-=far*at*at*works;
    light=1.;
  } else if(${is("turn")}) {
    float at=.125*turn_*pace(${rounds(1.1)})*works;
    p.xy=move.yz+vec2(from.x*cos(at)+from.y*sin(at),from.y*cos(at)-from.x*sin(at));
  } else if(${is("hand")} || ${is("swing")}) {
    float t=p_idle*${glsl(8 * Math.round(idleSeconds / 1.1 / 8))};
    float at=.125*turn_*(mod(floor(t),8.)+smoothstep(.55,.9,fract(t)));
    if(${is("swing")})
      at=.25*turn_*by*sin(turn_*p_idle*${rounds(2.3)})*(.65+.35*sin(turn_*p_idle*${rounds(0.9)}));
    at*=works;
    p.xy=move.yz+vec2(from.x*cos(at)+from.y*sin(at),from.y*cos(at)-from.x*sin(at));
  } else if(${is("sway")}) {
    p.x+=far*sin(turn_*p_idle*${rounds(1.1)})*works;
    light=.5;
  } else if(${is("look")}) {
    p.x+=.45*clamp(3.*sin(turn_*p_idle*${rounds(4.3)}),-1.,1.)*works;
    p.y=move.z+from.y*(1.-.9*works*spot(fract(p_idle*${rounds(3.2)})-.5,.03));
    light=.5;
  }
  // A light climbs all of it.
  light+=.7*spot(p.y+1.6-10.*fract(p_idle*${rounds(2.13)}),1.1);
  // It hops once when it is done, and rises for whoever it waits for.
  p.y+=1.1*sin(.5*turn_*clamp(p_states.z/${glsl(claimed)},0.,1.));
  p.y+=clamp(p_states.w/${glsl(claimed)},0.,1.2)*(.6+.2*alive*sin(turn_*p_idle*16.));
  return light*works;
}
`;
