// What a floor shows of the work of its agent.
//
// Everything follows from how many steps are finished. That number moves on
// springs, so three steps at once sweep over three rows, and at rest nothing
// moves. There is no list of events and no loop.
//
// work    finished steps, on a quick spring, and the same number on a slow
//         one, so that the light between both is new. Then 1 while a step runs
//         or 0 while the agent only thinks, and how many steps there will be,
//         or 0 if nobody knows
// states  how strong it shows that the agent is at work, that it failed and
//         that it finished well
// ended   run once from 0 to 1 when it fails or finishes, and stay at 1
//
// What AOS has only been told, and not seen itself, is as weak as `claimed` and
// jumps to its place without a roll.
import { height } from "../web/language.mjs";
import { glsl } from "./shade.ts";

/** The names of the states in the order of the parameter. */
export const states = ["busy", "error", "done"] as const;
/** How long the two clips of `ended` take, in seconds. */
export const endSeconds = { error: 2, done: 3.2 };
/** How long the tile of a step that failed falls. */
const fallSeconds = 0.17;
/** How strong `states` shows work that is only reported. */
export const claimed = 0.6;

const down = (n: number) => glsl(-n);
export const workTile = `
// A tile that fell out of its row, from 0 to 1. This is what a failure looks
// like everywhere: it has sunk straight down and is dark, with a red rim and a
// line through it.
void breakTile(inout Tile t, float fall, float strength) {
  t.lift=mix(t.lift,-${down(height.broken)},fall);
  t.size-=.08*fall;
  t.empty=max(t.empty,fall);
  t.through=max(t.through,fall);
  shine(t.shine,failedLight,strength*failedBlink(p_ended.x*${glsl(endSeconds.error)}-${glsl(fallSeconds)}),0.);
}
// Where step number "n" begins in the row, in tiles. If there are fewer steps
// than tiles, each one gets whole tiles.
float workEdge(float n, float wide) {
  float at=min(n,p_work.w)*wide/max(1.,p_work.w);
  return p_work.w<=wide?floor(at+.5):at;
}
void workTile(inout Tile t, vec2 cell, vec2 size) {
  float here=min(1.,2.*(p_states.x+p_states.y+p_states.z));
  if(here<.0005) return;
  float on=p_states.x, failed=p_states.y, ended=p_states.z;
  float wide=size.x, x=cell.x, row=size.y-1.-cell.y;
  bool front=row<.5, known=p_work.w>.5;
  // The step that comes next, and how far its row of tiles has rolled. It
  // starts at the back and ends in the front row, where the step stays.
  float next=floor(p_work.x+.02), part=clamp(p_work.x-next,0.,1.);
  float back=size.y>1.5?cell.y/(size.y-1.):1.;
  float phase=clamp(1.7*part-.7*back,0.,1.), landed=clamp(1.7*part-.7,0.,1.);
  // The front row starts again when it is full, and hands its light back.
  float full=known?0.:max(0.,ceil(p_work.x/wide-.001)-1.), before=full*wide;
  float a=known?workEdge(next,wide):next-before;
  float b=known?workEdge(next+1.,wide):a+1.;
  float lit=clamp(mix(a,b,landed)-x,0.,1.);
  float cooled=floor(p_work.y);
  float cool=known?mix(workEdge(cooled,wide),workEdge(cooled+1.,wide),p_work.y-cooled):p_work.y-before;
  float fresh=lit*(1.-clamp(cool-x,0.,1.));
  float handed=full>0.?smoothstep(0.,1.,1.8*(p_work.x-before)-.8*x/wide):1.;
  float older=front?1.-handed:(row<full-.5?1.:row<full+.5?handed:0.);
  // A full row without a next step yet: it will begin again on the left.
  if(!known && a>=wide) { a-=wide; b-=wide; }
  bool mine=x>=floor(a+.001) && x<ceil(b-.001);
  // Where the next step is in hand. As one lands, the following tiles take
  // the light over.
  float c=known?workEdge(next+2.,wide):b+1.;
  bool after=known?x>=floor(b+.001) && x<ceil(c-.001):x==mod(b,wide);
  float hand=max(mine?1.-smoothstep(0.,.5,part):0.,after?smoothstep(.5,.95,part):0.);
  float roll=mine && !front?sin(3.14159265*phase):0.;
  roll*=roll;
  float stands=front?max(lit,older):max(roll,older);

  // At work the floor lies lower: the agent has it now. What is finished
  // stands in its place. Known steps have an empty place until they are done.
  float slot=front && known?here*(1.-lit):0.;
  float low=max(${down(height.working)}*on,(.14+.07*on)*slot)+.04*on*p_work.z*hand;
  t.calm=max(t.calm,here);
  t.empty=slot;
  // The light of the agent, and of the place where its next step will land:
  // open while it runs, and dim while it thinks. Both are steady lamps, so what
  // moves here is always a step.
  float made=front?mix(traceLight,freshLight,fresh)*max(lit,.8*older):.33*traceLight*older;
  float open=p_work.z*steadyLight*(front?1.:.33);
  if(front) open+=(1.-p_work.z)*traceLight*.9;
  made=max(here*made,on*steadyLight*roll);
  open*=on*hand;

  // Finished: from the last step on, tile after tile locks into one plate.
  if(ended>.0005) {
    float last=known?wide-1.:mod(max(0.,next-1.),wide);
    float age=p_ended.y*${glsl(endSeconds.done)}-.34*sqrt(length(vec2(x-last,row)));
    float lock=smoothstep(0.,.42,age);
    low=max(low,${down(height.working)}*ended)*(1.-lock);
    stands*=1.-lock;
    t.join=ended*lock;
    t.empty*=1.-lock;
    made*=1.-lock;
    open*=1.-lock;
    // Nobody has to hurry for this, so its light comes and goes slowly.
    float green=ended*smoothstep(.05,.75,age)*exp(-2.4*max(0.,age-.75));
    shine(t.shine,doneLight,steadyLight*green*calmLight(),1.);
  }
  t.lift-=low*(1.-stands);
  t.size=mix(t.size,1.0004,t.join);
  // Failed: the tiles of this step fall out of the row and stay there. The
  // blow shakes and lights the tiles around, once.
  if(failed>.0005) {
    float gate=smoothstep(0.,.25,failed), age=p_ended.x*${glsl(endSeconds.error)}-${glsl(fallSeconds)};
    float hit=max(0.,age), struck=step(0.,age);
    float fall=age<0.?pow(1.+age/${glsl(fallSeconds)},2.):1.-.24*exp(-7.*hit)*abs(sin(13.*hit));
    // Several steps on one tile: only the last one it touches falls.
    if(mine && front && (p_work.w<=wide || x>=ceil(b-.001)-1.)) {
      made*=1.-gate;
      open*=1.-gate;
      float rest=mix(traceLight,steadyLight,clamp(2.*failed-1.,0.,1.));
      breakTile(t,gate*fall,gate*(rest+1.5*exp(-4.5*hit)*struck));
    } else {
      float away=length(vec2(max(0.,max(floor(a)-x,x-ceil(b-.001)+1.)),row));
      float wave=away-6.*hit;
      t.lift-=gate*.06*exp(-.5*away*away-5.*hit)*struck;
      shine(t.shine,failedLight,gate*struck*steadyLight*exp(-wave*wave*1.6-4.5*hit),0.);
    }
  }
  shine(t.shine,agentLight,made,1.);
  shine(t.shine,agentLight,open,0.);
}
`;
