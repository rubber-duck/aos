// What all materials of the World are written with, in GLSL: the colors and
// strengths of the visual language, lines that keep their width in pixels, and
// the one way in which a tile holds light. See web/language.mjs.
import { palette } from "../web/cyber-glass.mjs";
import { roles, strength } from "../web/language.mjs";
import { colorIn } from "./linear.ts";
import { neon, neonParts } from "./neon.ts";

export { colorIn, linearColor } from "./linear.ts";
export type Role = keyof typeof roles;

export const glsl = (n: number) => n.toFixed(4);
/** A color of the palette in GLSL, linear. */
export const rgb = (name: keyof typeof palette) => colorIn(palette[name]);
/** The light of someone or something, by its role in web/language.mjs. */
export const lightOf = (role: Role) => colorIn(roles[role].light);

const constants = Object.entries(strength)
  .map(([name, n]) => `const float ${name}Light=${glsl(n)};`)
  .join("\n");
/** For both shaders. */
export const basics = `${constants}
${neon}
float spot(float distance, float radius) {
  float d=distance/radius;
  return exp(-d*d);
}
float hash(vec2 p) {
  return fract(52.982*fract(dot(p,vec2(.06711056,.00583715))));
}
`;
// Lines are filtered in screen pixels, so that the same geometry reads as
// glass from the overview down to a single tile.
/** For fragment shaders. */
export const helpers = `${basics}
// Measure each coordinate along its screen-space normal. Using fwidth here
// widens the stroke at 45 degrees. Differentiate before wrapping tile UVs.
vec2 pixelSpan(vec2 p) {
  vec2 dx=dFdx(p),dy=dFdy(p);
  return max(vec2(.00001),sqrt(dx*dx+dy*dy));
}
vec2 tileLines(vec2 p) {
  vec2 span=pixelSpan(p);
  vec2 distance=abs(p-floor(p+.5))/span;
  // Retire lines before adjacent cells become indistinguishable edge-on.
  return max(vec2(0.),1.-distance)*(1.-smoothstep(vec2(.18),vec2(.5),span));
}
// How much of a pixel lies within "reach" of a line that is "d" away.
float covered(float d, float reach, float pixel) {
  return clamp((reach-abs(d))/max(pixel,.00001)+.5,0.,1.);
}
// A line of light, "d" from its middle. All lines have this shape: its core
// never gets thinner than a pixel, and its glow lies on what is beside it.
vec2 lineLight(float d, float wide, float pixel) {
  float seen=max(wide,.5*pixel);
  return vec2(covered(d,seen,pixel),.28*spot(d,seen+2.2*wide)+.075*spot(d,seen+6.*wide));
}
${neonParts}
`;

/**
 * For the vertex shader, because every tile has corners of its own: the light
 * that a tile holds. `shine` adds some to it. A `fill` of 1 lights the whole
 * tile and 0 only its rim.
 */
export const shine = `
const vec3 youLight=${lightOf("you")}, agentLight=${lightOf("agent")}, waitsLight=${lightOf("waits")},
  failedLight=${lightOf("failed")}, doneLight=${lightOf("done")};
struct Shine {
  vec3 rim;
  vec3 face;
};
void shine(inout Shine s, vec3 color, float strength, float fill) {
  s.rim+=color*strength;
  s.face+=color*strength*fill;
}
float tileSeed(vec2 p) {
  return fract(52.982*fract(dot(p,vec2(.06711056,.00583715))));
}
// The mesh of tiles packs the face and the cell of a corner into one number.
// Gives the middle of the cell, from the middle of the mesh, and its face.
vec3 tileCorner(float lane, vec2 size) {
  float bits=floor(lane*16384.+.5), cell=floor(bits/8.);
  return vec3(vec2(mod(cell,64.),floor(cell/64.))+.5-.5*size,mod(bits,8.));
}
// Where the camera looks on the ground at 0, and how many cells its picture is
// high. The camera alone decides both.
vec3 eyeOnGround() {
  vec3 scale=vec3(length(u_model[0].xyz),length(u_model[1].xyz),length(u_model[2].xyz));
  float level=-u_model[3].y/scale.y;
  vec2 o=-(u_mvp[3].xy+u_mvp[1].xy*level);
  vec2 a=u_mvp[0].xy, b=u_mvp[2].xy;
  float d=a.x*b.y-b.x*a.y;
  vec2 at=vec2(o.x*b.y-b.x*o.y,a.x*o.y-o.x*a.y)/(abs(d)<.0000001?.0000001:d);
  return vec3((u_model*vec4(at.x,level,at.y,1.)).xz,2./length(vec3(u_mvp[0].y,u_mvp[1].y,u_mvp[2].y)/scale));
}
// The way the camera looks, in the World and always down. The depth of an
// orthographic picture grows along it.
vec3 lookOnGround() {
  vec3 scale=vec3(length(u_model[0].xyz),length(u_model[1].xyz),length(u_model[2].xyz));
  vec3 ray=normalize(vec3(u_mvp[0].z,u_mvp[1].z,u_mvp[2].z)/scale);
  return ray.y>0.?-ray:ray;
}
`;
/**
 * The same light for the fragment shader. `outline` is how much a pixel is on
 * the rim of its tile, and `up` runs from the foot of a side to its top, where
 * most of the light is.
 */
export const shining = `
vec3 shining(vec3 rim, vec3 face, float outline, bool top, float up, out vec3 glow) {
  if(neon()>0.) {
    vec3 r=neonHue(rim), f=neonHue(face);
    // Whole tiles of white light would be all that one sees.
    float pale=smoothstep(.4,.7,min(f.r,min(f.g,f.b))/max(.0001,max(f.r,max(f.g,f.b))));
    f*=1.-.72*pale;
    r*=1.-.5*pale;
    float lamps=neonFine>0.?neonLamps(neonAt,neonFine):1.;
    glow=r*outline*7.+f*(top?.9:.2+.9*up*up)*mix(.25,1.,lamps);
    return f*.06;
  }
  // A pure color is darker than white, and a dark orange would be brown.
  float high=max(face.r,max(face.g,face.b)), low=min(face.r,min(face.g,face.b));
  face*=2.-low/max(.0001,high);
  vec3 c=rim*.75*outline+face*(top?.26:.05+.17*up*up);
  glow=c*(.1+.5*outline);
  return c;
}
`;
