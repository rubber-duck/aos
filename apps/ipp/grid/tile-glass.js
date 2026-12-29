// What a tile is made of, wherever it lies: in a floor or in a step of a graph.
// Both are the same dark glass on the same grid, so they look the same.
import { rgb } from "./shade.js";

/**
 * How high a tile is, in cells. Whatever is higher is a stack of them: the floor
 * itself, a step of a graph, and a tile that rises like a flag.
 */
export const tileHeight = 0.25;

/**
 * For fragment shaders, after `helpers`. `uv` runs over a whole face of what the
 * tiles make up together, which has the size `dim` in cells. On a side it runs
 * over one layer of the stack, and `own` is how much of the lines above and
 * below that belongs to it: two layers without a gap share the one between them.
 * `fp` is how much of `uv` a pixel covers, and `plan` is the place from the
 * corner. `tint` is its color and `level` how high the tile stands in the breath
 * of the ground, from 0 to 1. A `plate` of 1 has no seams, and an `empty` tile
 * is dark. `ray` is the way the camera looks.
 */
export const tileGlass = `
struct TileGlass {
  vec3 color;
  float outline;  // the rim of this tile
  float edge;     // the edge of all of them together
  float rim;      // the light beside that
};
TileGlass tileGlass(bool top, bool across, vec2 uv, vec2 fp, float own, vec2 dim, vec2 plan, vec3 ray, vec3 tint, float level, float plate, float empty) {
  vec2 q=uv-.5, gap=.5-abs(q);
  // At a shared crease the two faces each draw half a line. On the outer
  // silhouette keep the bright core one pixel inside the mesh, so fractional
  // coverage of the last sample cannot switch a bright line on or off.
  // Top UVs run along +X/-Z. Side U runs back-to-front on the left,
  // front-to-back on the right, and along +X on the forward face.
  vec2 along=top?vec2(ray.x,-ray.z):vec2(across?sign(ray.x)*ray.z:ray.x,ray.y);
  vec2 inset=step(vec2(0.),along*sign(q))*min(vec2(1.),.25/fp);
  vec2 pixels=gap/fp;
  vec2 stroke=clamp(1.09-abs(pixels-inset),0.,1.);
  // From far away the layers of a stack are one wall.
  if(!top) stroke.y*=own*(1.-smoothstep(.12,.3,fp.y));
  float edge=max(stroke.x,stroke.y);
  float px=max(0.,min(pixels.x,pixels.y));
  float d=max(0.,min(gap.x*dim.x,gap.y*dim.y));
  float rim=exp(-px*.65)*.11+exp(-d*8.)*.068;
  float sheen=spot(uv.x+.33*uv.y-.18,.23)+.53*spot(uv.x-.44*uv.y-.71,.21);
  // The rim of every tile, around its bevel. Front and back faces vary along
  // X, left and right faces along Z. Ignore the constant axis.
  vec2 lines=tileLines(plan);
  float seam=top?max(lines.x,lines.y):(across?lines.y:lines.x);
  seam*=1.-plate;
  // The glass itself: dim, and a little brighter the higher a tile stands.
  level*=level;
  vec3 white=mix(tint,${rgb("text")},.2);
  vec3 c=${rgb("deck")};
  c+=(${rgb("neutral")}*.05+tint*(.05+.08*level))*seam*(1.-edge);
  if(top) {
    c+=${rgb("line")}*(.024+.072*sheen);
    c+=tint*(.005+.02*sheen)*exp(-d*.7);
    c+=white*.014*sheen+tint*.05*exp(-d*6.);
  } else {
    // One continuous cut face, with a brighter upper lip.
    c*=.42+.78*smoothstep(.15,.83,uv.y);
    c+=tint*.02*uv.y+white*(.018*uv.y*uv.y+.014*sheen);
  }
  c+=tint*(.12*edge+rim*.34+.06*level*(edge+rim))+white*.089*edge;
  // Ease the cut face into shadow beneath the bevel.
  if(!top) c*=.14+.86*smoothstep(-.25,.84,uv.y/fp.y);
  c*=1.-.62*empty;
  vec2 foot=max(vec2(0.),1.35-.5*min(uv.y,1.-uv.y)/fp.yy);
  float outline=clamp(max(1.4*seam,top?edge:max(edge,own*foot.x)),0.,1.);
  return TileGlass(c,outline,edge,rim);
}
// The light of the World on a tile. It is where the camera looks.
float tileLamp(vec2 place) {
  return mix(.4,1.,groundLamp(place))*mix(1.,.55,groundLost());
}`;
