// The user's hand on the tiles of a floor. They rise and turn toward the
// pointer, and the tile right under it goes down when it is pressed.
//
// hand  where the pointer is, from the middle of the floor, how much the tiles
//       rise toward it and how much they are pressed
import { height } from "../web/language.mjs";
import { glsl } from "./shade.js";

export const handTile = `
void handTile(inout Tile t, vec2 middle) {
  float raise=p_hand.z, down=p_hand.w;
  if(raise+down<.002) return;
  vec2 to=p_hand.xy-middle;
  float far=length(to);
  vec2 off=abs(to);
  float on=smoothstep(.68,.4,max(off.x,off.y));
  float near=exp(-far*far/2.4);
  // Up: a soft hill. Only the tile under the pointer gets higher than its
  // place, so whatever stands on the floor stays clear.
  float up=raise*(1.-down);
  t.lift=mix(t.lift,-.1*(1.-near),up*min(1.,1.6*near))+up*${glsl(height.hand)}*on;
  t.lean+=up*to*(.05+.1*near)*near*(1.-.35*on);
  // Down: the tile goes under the finger and the ones beside it stay up.
  t.lift=mix(t.lift,mix(-.02*near,${glsl(height.pressed)},on),down*max(on,near));
  t.calm=max(t.calm,(up+down)*near);
  shine(t.shine,youLight,steadyLight*max(up*(on+.25*near),down*.55*near*(1.-on)),0.);
}
`;
