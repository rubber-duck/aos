// How the figures on the blocks of a graph move. A figure is still, like all
// matter, until its node is in a state that says something happens:
//
//   busy       its own parts move: wheels turn, bars play, a light goes from one
//              part to the next. A light climbs every figure, so that one without
//              such parts says it too
//   attention  it rises off its block and breathes there
//   done       it hops once
//   error      it is still, and its block has sunk
//
// Everything runs on `idle`, one number that a clip of IPP drives, and fades in
// with the light of the state. Without it a figure is as it was drawn. That is
// also what is left without a connection and with reduced motion.
//
// The mesh says for each corner which of these ways its part moves, around which
// place and by what. It has that in what is left of two of its color lanes.
import { idleSeconds } from "../web/ground.mjs";
import { faceLanes } from "./diagram-mesh.js";
import { glsl } from "./shade.js";
import { claimed } from "./work.js";

export const moves = {
  still: 0,
  /** Turns to the right. `by` is into how many equal parts a turn divides. */
  turn: 1,
  /** The same for a side face, whose light changes as it goes around. */
  turnSide: 2,
  /** Hops when it is its turn, which is `by` later than the first one. */
  hop: 3,
  /** Gets lower and higher over the height of `at`, `by` later. */
  play: 4,
  /** Moves on to the right by `by`, where the next one was. */
  advance: 5,
  /** Lights up when it is its turn. */
  light: 6,
  /** Looks from side to side, and blinks. */
  look: 7,
  /** Swings around `at`, like a needle. */
  swing: 8,
  /** Rises from what is below, the more the higher `by` is. */
  spread: 9,
};
/** `by` of a part that turns, for a shape that looks the same `n` times. */
export const around = (n) => n / 64;

// How exactly the lane says where the middle of a motion is.
const across = 32,
  up = 48;
const wayBits = 65536;
/** What the lanes say about a way to move. */
export function packed(way, [x, y] = [0, 0], by = 0) {
  const place =
    64 * Math.min(63, Math.max(0, Math.round(across * (x + 1)))) +
    Math.min(63, Math.max(0, Math.round(up * y)));
  const lane = (n) => (4096 * n + place) / wayBits;
  const own = { way: lane(way), by: Math.min(63, Math.round(64 * by)) / 64 };
  return way === moves.turn
    ? { ...own, side: { ...own, way: lane(moves.turnSide) } }
    : own;
}

const is = (name) => `way==${glsl(moves[name])}`;
// All rates count whole turns of `idle`, so that its loop has no seam.
const rounds = (seconds) => glsl(Math.round(idleSeconds / seconds));
/**
 * For the vertex shader. `figureMove` takes a point of a figure, from the middle
 * of its foot and for a figure of the size 1. It also gives the light that the
 * part has and changes how much light its face takes.
 */
export const figureMotion = `
const float turn_=6.2831853;
// What the lanes of a corner say, see motion.js.
float faceIn(float lane) { return floor(lane*${glsl(faceLanes)}+.00001); }
vec4 moveIn(vec3 lanes) {
  float code=floor(fract(lanes.z*${glsl(faceLanes)})*${glsl(wayBits)}+.5), place=mod(code,4096.);
  return vec4(floor(code/4096.),floor(place/64.)/${glsl(across)}-1.,mod(place,64.)/${glsl(up)},fract(lanes.y*128.));
}
float toneIn(float lane) { return floor(lane*128.)/127.; }
// Each in turn: it starts quickly and calms down.
float beat(float later) {
  float at=fract(p_idle*${rounds(2.13)}-later);
  return smoothstep(0.,.13,at)*(1.-smoothstep(.13,.5,at));
}
vec2 turned(vec2 p, float angle) {
  float c=cos(angle), s=sin(angle);
  return vec2(c*p.x+s*p.y,c*p.y-s*p.x);
}
float figureMove(inout vec3 p, inout float tone, vec4 move) {
  float alive=awake()*(1.-groundLost());
  float works=alive*smoothstep(0.,${glsl(0.9 * claimed)},p_states.x);
  float way=move.x, by=move.w, light=0.;
  vec2 from=p.xy-move.yz;
  if(${is("turn")} || ${is("turnSide")}) {
    float parts=by*64.;
    from=turned(from,works*turn_/parts*fract(p_idle*${rounds(8)}*parts));
    p.xy=move.yz+from;
    // Its light is that of the way it points now.
    if(${is("turnSide")}) {
      vec2 out_=normalize(from);
      tone=clamp(.1+max(0.,out_.y)+.14*max(0.,out_.x)-.1*max(0.,-out_.y),0.,1.);
    }
  } else if(${is("hop")}) {
    light=beat(by);
    p.y+=.12*light*works;
  } else if(${is("play")}) {
    float at=.62+.38*sin(turn_*(p_idle*${rounds(1.2)}+by))*sin(turn_*(p_idle*${rounds(3.1)}+2.*by));
    p.y=move.z+from.y*mix(1.,at,works);
  } else if(${is("advance")}) {
    // The last one goes as the next one comes.
    float x=move.y+by*works*smoothstep(.4,.9,fract(p_idle*${rounds(1.6)}));
    p.xy=vec2(x,move.z)+from*(1.-smoothstep(.62,.9,abs(x)));
  } else if(${is("light")}) {
    light=beat(by);
  } else if(${is("look")}) {
    float side=clamp(3.*sin(turn_*p_idle*${rounds(4.3)}),-1.,1.);
    p.x+=.075*side*works;
    p.y=move.z+from.y*(1.-.9*works*spot(fract(p_idle*${rounds(3.2)})-.5,.03));
    light=.5;
  } else if(${is("swing")}) {
    p.xy=move.yz+turned(from,works*(.34*sin(turn_*p_idle*${rounds(2.6)})-.2*sin(turn_*p_idle*${rounds(6.1)})));
  } else if(${is("spread")}) {
    float open=.5-.5*cos(turn_*p_idle*${rounds(3.2)});
    p.y+=.2*by*open*works;
    light=beat(.6*by);
  }
  // A light climbs all of it.
  light+=.7*spot(p.y+.3-1.8*fract(p_idle*${rounds(2.13)}),.2);
  // It hops once when it is done, and rises for whoever it waits for.
  p.y+=.2*sin(.5*turn_*clamp(p_states.z/${glsl(claimed)},0.,1.));
  p.y+=clamp(p_states.w/${glsl(claimed)},0.,1.2)*(.1+.035*alive*sin(turn_*p_idle*16.));
  return light*works;
}
`;
