// The material of the tiles of the ground that carry a voice between the user
// and the floor of an agent. They are solid and rise out of the ground.
import { ground, tileSize } from "../web/ground.mjs";
import {
  basics,
  glsl,
  helpers,
  lightOf,
  rgb,
  shine,
  shining,
} from "./shade.js";
import { voiceGround, voiceParameters } from "./voice.js";

const varyings = (way) => `
flat ${way} vec3 tileRim;
flat ${way} vec3 tileFace;
flat ${way} float tileHole;
flat ${way} vec3 eye;
flat ${way} float faceOf;
${way} vec2 plan;
`;
export const voiceGlass = {
  parameters: {
    dimensions: "vec3",
    tint: "vec3",
    idle: "f32",
    lost: "f32",
    ...voiceParameters,
  },
  vertex: `${basics}
${shine}
${voiceGround}
${varyings("out")}
void materialVertex() {
  vec3 vertex=a_position;
  vec3 at=tileCorner(a_color.z,p_dimensions.xz);
  VoiceWay v=voiceWay(at.xy);
  vertex.xz=at.xy+(vertex.xz-at.xy)*${glsl(tileSize)};
  if(a_position.y>0.) vertex.y+=v.rise+.002;
  Shine s=Shine(vec3(0.),vec3(0.));
  shine(s,youLight,v.you,1.);
  shine(s,agentLight,v.agent,1.);
  shine(s,mix(youLight,agentLight,v.taken),.35*v.line,.2);
  tileRim=s.rim;
  tileFace=s.face;
  tileHole=v.hole;
  bool nothing=v.rise+v.you+v.agent+v.line+v.hole<.004;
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
  if(tileHole>.5) {
    // A hole. Only the edge that catches the light is left of the tile.
    vec3 edge=${lightOf("you")}*.3;
    return vec4(edge*seam*.8+edge*.04,1.);
  }
  vec3 c=top?ground(v_position.xz,v_normal,0.):${rgb("deck")}*(.2+.9*uv.y*uv.y);
  float lip=clamp(1.35-.5*(1.-uv.y)/fp.y,0.,1.);
  vec3 glow;
  c+=shining(tileRim,tileFace,clamp(max(1.4*seam,top?0.:lip),0.,1.),top,uv.y,glow);
  ippSetEmission(glow);
  return vec4(c,1.);
}`,
};
