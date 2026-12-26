// How the tiles of a floor move once it is built. At rest they bob softly,
// each a little on its own. A floor that is picked up rises and its tiles
// loosen. When it moves, the front leads and the rest follows. The shader
// derives all of it from `idle` and `carry`, so only IPP's clock and springs
// have to run.
import { tileSize } from "../web/ground.mjs";

/** How far a floor rises while it is held, in cells. */
export const lift = 0.24;

/**
 * What a floor can say about its application, and how long one of its waves
 * takes in seconds. The shader keeps the states in this order.
 */
export const waveSeconds = { busy: 2.2, attention: 2.6, error: 2, done: 3.2 };

/**
 * `carry` holds how far the last tile is behind the first along X and Z, and
 * how much the floor is held, from 0 to 1. A tile only ever sinks from its
 * place, so whatever stands on the floor stays clear of it.
 *
 * Tiles are solid. They never enter each other or the ground, which is `under`
 * cells below the floor. That holds for every state, so nothing has to look
 * for collisions while it moves.
 */
export const tileMotion = `struct Tile {
  float lift;   // from its place, in cells
  float size;   // of its cell
  float level;  // how high it bobs, from 0 to 1
  float heat;   // how much its rim glows
  vec2 lean;    // its rise per cell along X and Z
  vec2 behind;  // from its place along X and Z
  float glow;   // how much it is lit by the wave of a state
};
float tileSeed(vec2 p) {
  return fract(52.982*fract(dot(p,vec2(.06711056,.00583715))));
}
// How high the wave of each state stands at a tile, from 0 to 1. They differ
// in how they move, so they can be told apart without their colors. All but
// the first start and end outside of the floor.
vec4 stateWaves(vec2 middle, vec2 size) {
  bool wide=size.x>=size.y;
  float along=wide?middle.x:-middle.y, span=.5*max(size.x,size.y);
  float far=length(middle), reach=.5*length(size);
  // Busy rolls along the floor without an end.
  float roll=.5+.5*cos(6.2831853*((along+.4*(wide?middle.y:middle.x))/7.-p_waves.x));
  // Attention spreads from the middle and waits a little.
  float ring=far-mix(-2.6,reach+2.6,min(1.,p_waves.y/.8));
  // An error closes in from the edge, twice in a row.
  vec2 beat=far-mix(vec2(reach+2.2),vec2(-2.2),clamp((p_waves.z-vec2(0.,.26))/.5,0.,1.));
  // Done passes once and leaves a glow behind.
  float ahead=along-mix(-span-2.4,span+13.,min(1.,p_waves.w/.9));
  return vec4(roll*roll,exp(-ring*ring/1.4),
    max(exp(-beat.x*beat.x/.9),exp(-beat.y*beat.y/.9)),
    ahead>0.?exp(-ahead*ahead/.9):exp(ahead/2.4));
}
Tile tileState(vec2 middle, vec2 size, float under) {
  const float turn=6.2831853;
  Tile t;
  float seed=tileSeed(middle+40.), other=tileSeed(1.7*middle.yx+53.);
  // A floor loosens from its middle and locks in from its edge.
  float held=p_carry.z;
  float away=length(middle/max(size,vec2(1.)))*1.414;
  float loose=held>0.?max(0.,min(held,1.6*held-.6*away)):0.;
  // A swell runs through the floor and every tile adds its own. Both count
  // whole turns of the loop. Without a running clock the tiles lie flat.
  float awake=smoothstep(0.,.006,min(p_idle,1.-p_idle));
  float swell=sin(turn*(p_idle*18.+p_delay-dot(middle,vec2(.11,.07))));
  float own=sin(turn*(p_idle*(13.+floor(7.*seed))+other));
  float rest=.5+.3*swell+.2*own;
  // A state takes over the motion. Its tiles sink deeper, so its wave stands
  // out, and light up as it passes. Without a clock they are lit evenly.
  float stated=dot(p_states,vec4(1.));
  float depth=.1;
  t.glow=0.;
  if(stated>.0005) {
    vec4 waves=stateWaves(middle,size), share=p_states/stated;
    float full=min(1.,stated);
    rest=mix(rest,.15*rest+.85*dot(share,waves),full);
    depth=mix(depth,dot(share,vec4(.22,.26,.32,.24)),full);
    t.glow=full*mix(.4,dot(share,waves),awake);
  }
  t.level=mix(1.,rest,awake);
  t.lift=(held>0.?loose:held)*${lift.toFixed(3)}-(depth+.08*loose)*(1.-t.level);
  t.size=mix(${tileSize.toFixed(3)},.86,loose);
  t.lean=(vec2(seed,other)-.5)*.14*loose;
  t.behind=vec2(0.);
  t.heat=.42*loose;
  float gap=length(p_carry.xy);
  if(gap>.0005) {
    vec2 way=p_carry.xy/gap;
    float reach=max(.5,.5*dot(abs(way),size)-.5);
    float back=clamp(.5+.5*dot(middle,way)/reach,0.,1.);
    // The floor stretches along its way, which only takes tiles apart. Each
    // is early or late by less than half of the gap to the next one.
    float room=.49*(1.-t.size)*min(1.,2.*gap);
    t.behind=p_carry.xy*back+way*room*(2.*seed-1.);
    // The rear hangs, and every tile leans into the way it goes.
    t.lift-=.5*gap*back*back;
    t.lean-=way*min(.24,.3*gap);
    t.heat=min(1.,t.heat+1.3*gap*back);
  }
  // On the ground a tile first lies flat, and then its lowest corner stops.
  float edge=.5*t.size;
  float dip=edge*(abs(t.lean.x)+abs(t.lean.y));
  t.lean*=clamp((under+max(0.,t.lift))/max(dip,.0001),0.,1.);
  t.lift=max(t.lift,edge*(abs(t.lean.x)+abs(t.lean.y))-under);
  return t;
}`;
