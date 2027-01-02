// The material of a mark: the rim of one tile at the edge of a floor, drawn as
// a pen would. It says what became of a message, and it stays for as long as
// that is open.
//
//   open at the front   a question that has no answer yet
//   closed and full     the answer is there
//   crossed out         it was refused or failed
//   only its corners    nobody knows
//
// It lies on its tile, which holds still under it (`heldTiles` in door.ts).
//
// lane   which edge of the floor: 0 front, 1 right, 2 back and 3 left, and 1 if
//        the light comes in at the other corner
// drawn  how much of the rim is drawn, how open its front is, how much only its
//        corners are left, and how far it is crossed out
// fill   how full it is, and the light of its face and of its rim
// inside the color that fills it
import { basics, helpers } from "./shade.ts";
import type { Material } from "./types.ts";

export const markEdges = ["front", "right", "back", "left"];

export const markGlass = {
  parameters: {
    dimensions: "vec3",
    tint: "vec3",
    raise: "f32",
    lane: "vec2",
    drawn: "vec4",
    fill: "vec3",
    inside: "vec3",
  },
  // The mesh is a block as large as its tile. Everything of it lies a hair in
  // front of that.
  vertex: `${basics}
out vec3 onTile;
flat out float faceOf;
void materialVertex() {
  vec3 scale=vec3(length(u_model[0].xyz),length(u_model[1].xyz),length(u_model[2].xyz));
  onTile=a_position*scale/p_dimensions+.5;
  faceOf=floor(a_color.z*8.+.5);
  vec3 vertex=a_position;
  vertex.xz*=.932;
  vertex.y+=(p_raise+.004*sign(vertex.y))/scale.y;
  gl_Position=u_mvp*vec4(vertex,1.);
  gl_Position.z-=.00012*gl_Position.w;
  v_position=(u_model*vec4(vertex,1.)).xyz;
  v_color=a_color;
  v_normal=vec3(0.,1.,0.);
  v_uv=a_color.xy;
  v_weight=0.;
}`,
  fragment: `${helpers}
in vec3 onTile;
flat in float faceOf;
vec4 lit(vec3 c, vec3 emission) {
  if(neon()>0.) return neonOver(neonLit(c,5.));
  float alpha=clamp(max(c.r,max(c.g,c.b)),0.,1.);
  ippSetEmission(emission/max(alpha,.05));
  return vec4(c/max(alpha,.001),alpha);
}
// "u" runs along the edge of the floor from the corner where the light comes
// in, and "w" from the back of the tile to that edge.
vec4 materialFragment() {
  vec3 at=onTile;
  float edge=p_lane.x;
  vec2 q=edge<.5?at.xz:edge<1.5?vec2(1.-at.z,at.x):edge<2.5?1.-at.xz:vec2(at.z,1.-at.x);
  if(p_lane.y>.5) q.x=1.-q.x;
  float u=q.x, w=q.y;
  float drawnTo=p_drawn.x, open=p_drawn.y, apart=p_drawn.z, crossed=p_drawn.w;
  float full=p_fill.x, face=p_fill.y, line=p_fill.z;
  float corners=mix(.52,.24,apart);
  float strong=max(0.,line-.35);
  if(faceOf>2.5) {
    vec2 px=max(vec2(.0001),fwidth(q));
    const float wide=.052;
    float rim=0., inside=0.;
    // Left and back on one way around, then front and right on the other.
    vec4 far=vec4(u,w,1.-w,1.-u), on=vec4(1.-w,1.+u,u,2.-w)*.5;
    vec4 place=vec4(w,u,u,w), across=px.xyyx;
    for(int i=0;i<4;++i) {
      float drawn=clamp((drawnTo-on[i])*9.+1.,0.,1.)*step(.0001,drawnTo);
      drawn*=step(min(place[i],1.-place[i]),corners);
      if(i==2) drawn*=1.-open;
      rim=max(rim,drawn*clamp((max(wide,1.1*across[i])-far[i])/across[i]+.5,0.,1.));
      inside=max(inside,drawn*exp(-far[i]*6.5));
    }
    float slant=u-w;
    rim=max(rim,crossed*covered(slant,.05,fwidth(slant)));
    // It fills from the edge of the floor to the back.
    float filled=smoothstep(0.,.12,full*1.12-(1.-w));
    vec3 c=p_inside*filled*face*(.55+.25*w)+p_tint*line*(rim+.16*inside);
    return lit(c,p_tint*rim*strong*.85+p_inside*filled*max(0.,face-.5)*.5);
  }
  // On the sides only the upper edge, and the light that spills over it.
  bool front=faceOf<1.5;
  bool facing=front?(edge<.5||(edge>1.5&&edge<2.5)):(edge>.5&&edge<1.5)||edge>2.5;
  float down=1.-at.y, tall=p_dimensions.y;
  float along=front?at.x:at.z;
  float py=max(.0001,fwidth(at.y)*tall), pa=max(.0001,fwidth(along));
  float lip=clamp((.03-down*tall)/py+.5,0.,1.)*step(min(along,1.-along),corners)*smoothstep(.5,1.,drawnTo);
  float side=covered(min(along,1.-along)-.02,.02,pa)*exp(-3.2*down)*step(apart,.5);
  float shown=facing?1.-open:1.;
  vec3 c=p_tint*line*(lip*shown+.5*side*smoothstep(0.,.4,drawnTo))
    +p_inside*full*face*(facing?.5:.3)*exp(-2.6*down);
  return lit(c,p_tint*lip*shown*strong*.6);
}`,
} satisfies Material;
