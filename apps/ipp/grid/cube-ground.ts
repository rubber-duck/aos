// What the assistant does to the tiles below it. It has no floor of its own, so
// its light is on whatever it floats over: the ground, and the floors of
// applications. It stands over whole tiles, and those are the ones that it lights.
//
// What the user says runs over the ground to the cube. What the cube says runs
// back on the same way, so the two are each other's mirror image.
//
// over   where the middle of the cube is, from the middle of the mesh or of the
//        floor, how strong its light is there, and half its width, all in cells
// moods1, moods2   see cube-glass.ts
import { ground, tileSize } from "../web/ground.mjs";
import { basics, glsl, helpers, rgb, shine, shining } from "./shade.ts";
import { edge, leaves, spoken } from "./cube-glass.ts";
import { groundSpeed, voiceParameters, voicePulse } from "./voice.ts";
import type { Material, Parameters } from "./types.ts";

const below = `
// How much of a tile the cube covers that is "off" from its middle.
float belowCube(vec2 off, vec4 over) {
  vec2 covers=clamp(over.w+.5-abs(off),0.,1.);
  return over.z*covers.x*covers.y;
}`;

/** For a floor, as one of the things that move its tiles. */
export const cubeParameters = {
  over: "vec4",
  overLight: "vec3",
} satisfies Parameters;
export const cubeTile = `${below}
void cubeTile(inout Tile t, vec2 middle) {
  if(p_over.w<.01) return;
  float foot=belowCube(middle-p_over.xy,p_over);
  // What floats over them presses them down a little.
  t.lift-=.1*foot;
  t.calm=max(t.calm,min(1.,foot));
  shine(t.shine,p_overLight,.22*foot,.3);
}`;

const varyings = (way: "in" | "out") => `
flat ${way} vec3 tileRim;
flat ${way} vec3 tileFace;
flat ${way} vec3 eye;
flat ${way} float faceOf;
${way} vec2 plan;
`;
/** The tiles of the ground around it. They are solid and rise out of it. */
export const cubeGroundGlass = {
  parameters: {
    dimensions: "vec3",
    tint: "vec3",
    idle: "f32",
    lost: "f32",
    over: "vec4",
    moods1: "vec4",
    moods2: "vec4",
    ...voiceParameters,
  },
  vertex: `${basics}
${shine}
${voicePulse}
${below}
${varyings("out")}
void materialVertex() {
  vec3 vertex=a_position;
  vec3 at=tileCorner(a_color.z,p_dimensions.xz);
  vec2 off=at.xy-p_over.xy;
  float foot=belowCube(off,p_over);
  // The way between the message line and the cube, in squares too.
  vec2 way=p_over.xy-p_voicePlace.xy, from=at.xy-p_voicePlace.xy;
  float span=max(.001,length(way)), along=dot(from,way/span);
  float across=abs(dot(from,vec2(-way.y,way.x)/span));
  float open=mix(1.1,p_over.w+.4,clamp(along/span,0.,1.));
  float inside=(1.-smoothstep(.6*open,1.15*open,across))*smoothstep(-.9,.3,along)*(1.-smoothstep(span-.6,span+.4,along));
  float hears=p_moods1.x, says=p_moods1.z;
  // The cube's own words come through it first, and go on from its front.
  float left=max(0.,span-p_over.w-along);
  vec2 voice=voiceAt(vec2(max(0.,along),left)/${glsl(groundSpeed)}+vec2(0.,${glsl(edge * leaves)}));
  voice*=vec2(hears,says)*inside*(.75+.25*tileSeed(at.xy+61.));
  float line=(1.-smoothstep(.5,.8,across))*smoothstep(-.9,.3,along)*(1.-smoothstep(span-p_over.w-.5,span-p_over.w+.5,along));
  float rise=.5*(voice.x+voice.y);
  vertex.xz=at.xy+(vertex.xz-at.xy)*${glsl(tileSize)};
  if(a_position.y>0.) vertex.y+=rise+.002;
  Shine s=Shine(vec3(0.),vec3(0.));
  float asks=p_moods2.x, failed=p_moods2.y, done=p_moods2.z;
  // It has one light, that of what matters most to the user.
  vec3 mood=mix(mix(mix(mix(agentLight,youLight,hears),doneLight,done),failedLight,failed),waitsLight,asks);
  float calm=p_moods2.w;
  shine(s,mood,(1.-calm)*(1.-.4*done)*(.36*foot),.3);
  shine(s,youLight,voice.x+.3*line*hears,.8);
  shine(s,agentLight,${glsl(spoken.tiles)}*voice.y+.3*line*says*(1.-hears),.8);
  tileRim=s.rim;
  tileFace=s.face;
  bool nothing=rise+foot*(1.-calm)+voice.x+voice.y+line*max(hears,says)<mix(.03,.05,neon());
  gl_Position=nothing?vec4(2.,2.,2.,1.):u_mvp*vec4(vertex,1.);
  eye=eyeOnGround();
  faceOf=at.z;
  plan=a_position.xz;
  v_position=(u_model*vec4(vertex,1.)).xyz;
  v_color=a_color;
  v_normal=lookOnGround();
  v_uv=a_position.xz;
  v_weight=a_position.y;
}`,
  fragment: `${helpers}
${ground(rgb)}
${shining}
${varyings("in")}
vec4 materialFragment() {
  groundEye=eye;
  vec2 uv=v_color.xy, fp=pixelSpan(uv);
  bool top=faceOf>2.5;
  vec2 lines=tileLines(plan+.5*p_dimensions.xz);
  float seam=top?max(lines.x,lines.y):(faceOf>1.5?lines.y:lines.x);
  vec3 c=top?ground(v_position.xz,v_normal,0.):${rgb("deck")}*(.2+.9*uv.y*uv.y);
  if(neon()>0.) {
    c=neonDark(c)*mix(1.,.6,min(1.,8.*max(tileFace.r,max(tileFace.g,tileFace.b))));
    neonAt=top?plan+.5*p_dimensions.xz:vec2(faceOf>1.5?plan.y:plan.x,v_position.y);
    neonFine=14.;
    if(top) ippSetReflection(vec3(0.,1.,0.),.3,.8*neonWet(v_normal));
  }
  float lip=clamp(1.35-.5*(1.-uv.y)/fp.y,0.,1.);
  vec3 glow;
  c+=shining(tileRim,tileFace,clamp(max(1.4*seam,top?0.:lip),0.,1.),top,uv.y,glow);
  ippSetEmission(glow);
  return vec4(c,1.);
}`,
} satisfies Material;
