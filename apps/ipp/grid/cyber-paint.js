// Planar IPP paint in linear color. Profile contains radius, rim strength,
// opacity and the surface type. Derivatives keep the bevel at pixel scale
// on an oblique world canvas and on the Shell's screen-aligned canvas.
export const cyberPaint = `
vec2 uv=position/size;
float kind=p_profile.w;
vec3 tint=p_tint.rgb;
vec3 shine=p_light.rgb;
if(kind==3.) {
  // A miniature glass column. Its cap fits inside the bar's extent.
  float w=size.x;
  vec2 p=position/w;
  float bottom=size.y/w;
  // Union of the three projected faces. Separate seams keep the bevel
  // a narrow line even when an entire face is smaller than one pixel.
  float aa=max(.012,fwidth(p.y));
  vec2 front=min(p-vec2(.05,.27),vec2(.73,bottom-.06)-p);
  vec2 roof=vec2(p.x-(.27-p.y),p.y);
  vec2 cap=min(roof-vec2(.05,.07),vec2(.73,.27)-roof);
  vec2 side=vec2(p.x,p.y+(p.x-.73));
  vec2 wall=min(side-vec2(.73,.27),vec2(.93,bottom-.06)-side);
  float fd=min(front.x,front.y), td=min(cap.x,cap.y), sd=min(wall.x,wall.y);
  float d=max(fd,max(td,sd));
  float rim=exp(-abs(d)/max(.016,.44*aa));
  float face=td>fd && td>sd?.56:sd>fd?.13:.24;
  vec3 c=tint*(face+.10*uv.y+.14*exp(-abs(p.x-.18)*22.));
  c+=mix(tint,shine,.62)*(.72*rim+.10*exp(-abs(d)*13.));
  float alpha=mix(.16*exp(-abs(d)*9.),1.,smoothstep(-aa*.5,aa*.5,d));
  return vec4(c,alpha);
}
float r=min(p_profile.x,.5*min(size.x,size.y));
vec2 q=abs(position-.5*size)-.5*size+vec2(r);
// Only the outside end of the send facet follows the rounded plate.
// The diagonal clips a flat top and bottom all the way to their intersection.
if(kind==-5.) q.x=position.x-size.x+r;
float d=length(max(q,0.))+min(0.,max(q.x,q.y))-r;
float px=max(.05,length(vec2(dFdx(d),dFdy(d))));
float depth=max(0.,-d);
float rim=clamp(1.5-depth/px,0.,1.);
float angle=uv.x+.28*uv.y;
float glint=exp(-abs(angle-.23)*7.)+.6*exp(-abs(angle-.93)*14.);
float light=.32+.32*(1.-uv.y)+.36*glint;
float opacity=p_profile.z;
vec3 body;
if(kind<=0.) {
  // Oblique, low contrast reflections leave a quiet area behind type.
  float reflection=.004*glint+.006*exp(-uv.y*8.)+.002*exp(-uv.x*10.);
  body=tint*(.70+.32*light)+shine*reflection;
  if(kind==-3.) {
    // A continuous strip with one shared seam against the content plane.
    body+=shine*(.04*exp(-uv.x*9.)+.15*exp(-(size.x-position.x)/.6));
  } else if(kind<=-4.) {
    body+=shine*(.06*exp(-depth/5.)+.035*exp(-uv.y*4.));
    if(kind==-5.) {
      float edge=position.x-(1.-uv.y)*size.y*.48;
      body+=shine*(.06+.18*exp(-abs(edge)));
      opacity=smoothstep(-.65,.65,edge);
      rim*=step(0.,edge);
    }
  } else if(kind==-2.) {
    body+=shine*.028*exp(-depth/6.);
    body*=1.-.25*uv.y;
  } else if(kind==0.) {
    body+=shine*(.042*exp(-depth/2.5)*light+.009*glint);
    body*=1.-.23*exp(-abs(depth/px-1.6));
  }
} else if(kind==1.) {
  // A colored key with a bright lip above a darker inner shoulder.
  body=tint*(.51+.46*light)+shine*(.086*glint+.12*exp(-uv.y*12.));
  body*=1.-.24*exp(-abs(depth/px-1.6));
} else {
  float tip=exp(-abs(size.x-position.x-1.5)/max(1.,px));
  body=mix(tint,shine,smoothstep(.22,.96,uv.x))*(1.12-.46*uv.y);
  body+=vec3(.75)*tip+shine*.34*exp(-abs(size.x-position.x)/10.);
}
body+=shine*p_profile.y*rim*light;
float coverage=r>0.?clamp(.5-d/px,0.,1.):1.;
return vec4(body,coverage*min(1.,opacity+rim));`;
