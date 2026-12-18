declare const ippGrid: { rgb(role: string): string };

export const waveVertex = `
void materialVertex() {
  float t=a_color.x, x=a_position.x;
  float strand=floor(t*48.+.5);
  float group=mod(strand,4.);
  float lane=floor(strand/4.)/11.-.5;
  float seed=fract(sin(strand*19.713)*874.2);
  float phase=p_phase;
  float envelope=pow(max(0.,1.-x*x),1.25);
  float level=max(p_signal.x,p_signal.y);
  float amplitude=p_signal.z>.75 ? .27+.78*level : .88;
  float carrier=10.4*x+1.58*group+.62*lane+.95*sin(phase+.7*group);
  float bend=.88*sin(carrier+.46*sin(phase+4.4*x))+
             .32*sin(16.5*x+group-phase+lane)+
             .15*sin(7.*x+seed*3.+phase);
  float y=1.18*tanh((bend+.64*lane)*envelope*amplitude);
  float z=.44*sin(carrier+.42*phase)+.44*lane;
  float radius=.115+.09*envelope;
  float edge=a_position.y;
  vec3 vertex=vec3(x*9.85, y+edge*radius, z);
  v_position=vec3(x,group,seed);
  v_color=vec3(edge,lane,a_color.z);
  gl_Position=u_mvp*vec4(vertex,1.);
}`;
export const wave = `
vec4 materialFragment() {
  float x=v_position.x, group=v_position.y, seed=v_position.z;
  float d=abs(v_color.x), lane=abs(v_color.y);
  float fade=1.-smoothstep(.65,1.,abs(x));
  float pulse=.5+.5*cos(16.*x-2.*p_phase+seed*4.);
  float intensity=(.38+.69*pulse)*(.62+.38*seed);
  vec3 cyan=${ippGrid.rgb("accent")};
  vec3 gold=${ippGrid.rgb("amber")};
  vec3 color=group<.5?cyan:group<1.5?gold:group<2.5?mix(gold,${ippGrid.rgb("copper")},.72):mix(cyan,gold,.42);
  color=mix(color,cyan,smoothstep(.02,.65,p_signal.x));
  color=mix(color,gold,smoothstep(.02,.65,p_signal.y));
  float px=max(fwidth(v_color.x),.008);
  float wire=.028+(.036+.018*pulse)*(1.-smoothstep(.04,.31,lane));
  float core=(1.-smoothstep(max(0.,wire-.55*px),wire+.55*px,d))*min(1.,2.*wire/px);
  float sparkle=pow(max(0.,cos(384.*x+seed*45.)),8.);
  float grain=lane>.35?.19+.81*sparkle:1.;
  float halo=.18*exp(-24.*d*d)+.044*exp(-4.*d*d);
  color=mix(color,vec3(1.),.54*pulse*core);
  ippSetEmission(color*core*(.37+.85*pulse));
  return vec4(color, min(1.,fade*intensity*(core*grain*1.35+halo)));
}`;
