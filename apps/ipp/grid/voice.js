// The voice of a conversation, as height and light of tiles. Eight pulses carry
// it. A pulse starts with a syllable and runs away from whoever speaks. IPP's
// clock moves it on, so a level is only needed when the voice gets louder, and
// no level means that nothing moves.
//
// voiceAges1/2    run from 0 to 1 in `pulseSeconds`, one per pulse
// voiceLevels1/2  how loud each one is: above 0 it is the user, below 0 the
//                 agent
// voicePlace      for a floor the foot of what stands on it, as X and Z from its
//                 middle, the seconds that the user's voice needs to get there,
//                 and who has the turn: 1 the user, -1 the agent. For the
//                 ground where the user's voice starts and where it arrives,
//                 from the middle of the mesh
// voiceTurn       the part of the way that is open, in cells, and how much the
//                 user's last words stand on a floor. On the ground this is how
//                 much the agent has the way, or below 0 how it is cut. Then for
//                 a floor how much of the words the agent has taken, and for the
//                 ground how many cells the agent's voice has come before it
//                 leaves the floor
import { glsl } from "./shade.js";

/** How many pulses there are. */
export const pulses = 8;
/** How long the clip of one pulse takes, in seconds. After that it is over. */
export const pulseSeconds = 2.4;
/** How fast a voice crosses the ground and a floor, in cells per second. */
export const groundSpeed = 13;
export const floorSpeed = 8;
/** How long a syllable takes to its full height, in seconds. */
const attack = 0.085;
/** How `voiceTurn.z` cuts the way. */
export const cuts = { muted: -1 };

export const voiceParameters = {
  voiceAges1: "vec4",
  voiceAges2: "vec4",
  voiceLevels1: "vec4",
  voiceLevels2: "vec4",
  voicePlace: "vec4",
  voiceTurn: "vec4",
};

const pulse = `
// How loud the user (x) and the agent (y) are "after" seconds away from the
// source. A syllable rises fast and falls slowly.
vec2 voiceAt(vec2 after) {
  const float span=${glsl(pulseSeconds)}, attack=${glsl(attack)};
  vec4 a=max(vec4(0.),(p_voiceAges1*span-after.x)/attack);
  vec4 b=max(vec4(0.),(p_voiceAges2*span-after.x)/attack);
  vec4 c=max(vec4(0.),(p_voiceAges1*span-after.y)/attack);
  vec4 d=max(vec4(0.),(p_voiceAges2*span-after.y)/attack);
  float you=dot(max(vec4(0.),p_voiceLevels1),a*a*exp(2.-2.*a))
    +dot(max(vec4(0.),p_voiceLevels2),b*b*exp(2.-2.*b));
  float its=dot(max(vec4(0.),-p_voiceLevels1),c*c*exp(2.-2.*c))
    +dot(max(vec4(0.),-p_voiceLevels2),d*d*exp(2.-2.*d));
  // The end of a tail is too little to see and would leave tiles standing.
  vec2 loud=max(vec2(0.),vec2(you,its)-.03);
  return loud/(1.+.22*loud);
}
// The user's last eight syllables stand side by side. Each keeps the place
// "f", from 0 to 1, that it got when it arrived, until another one lands there.
float voiceColumn(float f, float after) {
  float at=clamp(floor(f*8.),0.,7.);
  vec4 one=vec4(equal(vec4(0.,1.,2.,3.),vec4(mod(at,4.))));
  float age=dot(one,at<4.?p_voiceAges1:p_voiceAges2)*${glsl(pulseSeconds)};
  float level=max(0.,dot(one,at<4.?p_voiceLevels1:p_voiceLevels2));
  float since=age-after;
  float there=smoothstep(0.,.11,since)*(1.+.35*exp(-since*since*40.)*step(0.,since));
  return level*max(there,1.-smoothstep(0.,.14,age));
}`;

export const voiceTile = `${pulse}
// While somebody talks, the rows in front of the window belong to the voice.
// The work of the agent stays on the rest of the floor.
void voiceTile(inout Tile t, vec2 p, vec2 size) {
  float turn=p_voicePlace.w, words=max(0.,p_voiceTurn.z);
  float share=min(1.,abs(turn)+words)*(1.-min(1.,p_carry.z));
  float foot=p_voicePlace.y, rows=max(1.,.5*size.y-foot);
  float row=(p.y-foot)/rows; // 0 at the window, 1 at the front edge
  if(share<=0. || row<0.) return;
  // The rows at the edge have the words, even if there is only one.
  float front=smoothstep(.45,.75,row+.5/rows);
  float f=p.x/size.x+.5;
  float far=length(vec2(p.x-p_voicePlace.x,.8*(p.y-foot)));
  vec2 loud=voiceAt(vec2(p_voicePlace.z+.03*abs(p.x-p_voicePlace.x),far/${glsl(floorSpeed)}));
  float half_=.5*size.x+abs(p_voicePlace.x);
  float crown=1.-.62*pow(clamp(abs(p.x-p_voicePlace.x)/half_,0.,1.),1.6);
  float its=loud.y*crown*mix(.34,1.,front)*(.86+.14*tileSeed(p+17.));
  // The agent takes the words from left to right. Each one lifts, turns white
  // and sinks: now the agent has it.
  float taken=smoothstep(0.,1.,clamp((p_voiceTurn.w*1.3-f)/.3,0.,1.));
  float lifted=sin(3.14159265*taken);
  float column=voiceColumn(f,p_voicePlace.z)*front;
  float you=words*column*(1.-taken);
  float yours=max(0.,turn), agents=max(0.,-turn);
  // Beyond 1 it stands still, for people who want no motion.
  float rise=.56*you+.8*its+.24*front*max(0.,agents-1.)
    +words*(.16*lifted-.13*taken-.1*(1.-taken)*(1.-min(1.,column)));
  t.lift=mix(t.lift,min(0.,rise),share);
  t.post=max(t.post*(1.-share),max(0.,rise));
  t.calm=max(t.calm,share);
  t.shine.rim*=1.-share;
  t.shine.face*=1.-share;
  shine(t.shine,youLight,you+.1*loud.x*yours*(1.-taken),1.);
  shine(t.shine,youLight,traceLight*front*yours*(1.-taken),0.);
  shine(t.shine,agentLight,its+words*(.55*lifted+traceLight*taken)+.16*front*agents,1.);
}
`;

/** The tiles of the ground between the user and the floor of an agent. */
export const voiceGround = `${pulse}
struct VoiceWay {
  float rise;  // of the tile, in cells
  float you, agent, line;
  float taken; // how much of the line is in the agent's light
  float hole;  // 1 for a missing tile
};
// "p" is the middle of a tile, from the middle of the mesh. The voice leaves
// the message line as rings and opens toward the floor.
VoiceWay voiceWay(vec2 p) {
  VoiceWay v;
  vec2 way=p_voicePlace.zw-p_voicePlace.xy;
  float span=max(.001,length(way));
  vec2 dir=way/span, from=p-p_voicePlace.xy;
  float along=dot(from,dir), across=abs(dot(from,vec2(-dir.y,dir.x)));
  float reach=length(from);
  float open=1.05+.34*max(0.,along);
  float side=(1.-smoothstep(.45*open,1.25*open,across))*smoothstep(-.9,.2,along);
  float seed=tileSeed(p+61.);
  // The agent's voice comes out over the front edge of its floor and fades.
  float beside=abs(p.x-p_voicePlace.z), before=max(0.,p.y-p_voicePlace.w);
  float far=length(vec2(beside,before+p_voiceTurn.w));
  vec2 loud=voiceAt(vec2(reach/${glsl(groundSpeed)},far/${glsl(floorSpeed)}));
  float inside=step(along,p_voiceTurn.y+.5);
  v.you=pow(loud.x,1.25)*side*inside*(.72+.28*seed);
  v.agent=loud.y*.7*exp(-before/.85)*(1.-smoothstep(1.8,3.6,beside));
  // The open way is the row of tiles between the two, flat and barely lit.
  float line=1.-smoothstep(.5,.8,across);
  v.line=line*smoothstep(p_voiceTurn.x-.5,p_voiceTurn.x+.5,along)*(1.-smoothstep(p_voiceTurn.y-.5,p_voiceTurn.y+.5,along));
  v.taken=max(0.,p_voiceTurn.z);
  // Where the user is muted a tile of the way is missing at their end.
  v.hole=line*step(p_voiceTurn.x-1.3,along)*step(along,p_voiceTurn.x-.3)*step(p_voiceTurn.z,-.5);
  v.rise=.92*v.you+.3*v.agent;
  return v;
}
`;
