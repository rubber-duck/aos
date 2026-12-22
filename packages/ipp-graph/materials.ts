import type { graphView } from "./draw";

// Only the browser bridge needs the live, target-matched SDK. Layout and
// scene preparation are ordinary TypeScript, also usable outside a worker.
export type World = {
  createAsset(kind: number, bytes: ArrayBuffer): Promise<{ source: string }>;
};
export type Contract = {
  encodeShaderDefinition(definition: {
    parameters: Record<string, "f32" | "vec3">;
    backends: Record<string, { vertex: string; fragment: string }>;
  }): Uint8Array<ArrayBuffer>;
};

// The actor supplies [0,1] local coordinates. Measuring the second-closest
// face draws the physical rims without outlining tessellation triangles.
const spatialGlass = `
float median3(vec3 d) {
  return max(min(d.x,d.y),min(max(d.x,d.y),d.z));
}
vec4 materialFragment() {
  // Decode the local X range written by pane() before measuring edges.
  float highlight=step(.5,v_color.x);
  vec3 tint=mix(p_tint,p_highlight,highlight);
  vec3 q=vec3(4.*v_color.x-3.*highlight,v_color.yz)-.5;
  vec3 d=.5-abs(q);
  vec3 light=mix(tint,vec3(1.),.24);
  if(p_form==8. || p_form==9.) {
    // Plaque coordinates store the height-to-width ratio in blue.
    // Evaluate the bevel in height units and its hairline in pixels.
    bool heading=p_form==9.;
    vec2 inset=d.xy/vec2(max(.001,v_color.z),1.);
    vec2 corner=vec2(.16)-inset;
    float edge=.16-length(max(corner,vec2(0.)))-min(0.,max(corner.x,corner.y));
    float pixel=clamp(fwidth(edge),.001,.18);
    float rim=1.-smoothstep(.0,1.15,edge/pixel);
    float haze=exp(-max(edge,0.)*9.);
    float reflection=pow(max(0.,v_color.y),4.);
    vec3 base=tint*(heading?.044:.060+.123*reflection+.018*q.x);
    vec3 sheen=light*(rim*(heading?.24:.41)+haze*(heading?.026:.094));
    ippSetEmission(light*(heading?.09:.26)*rim);
    return vec4(base+sheen,1.);
  }
  vec3 pixels=d/max(fwidth(q),vec3(.00001));
  float edge=median3(d);
  float distancePx=median3(pixels);
  float silhouette=0.;
  float top=1.-step(.0001,d.y);
  float side=1.-step(.0001,d.x);
  if(p_form==1. || p_form==2. || p_form==7.) {
    vec2 radial=p_form==2.?q.xy:q.xz;
    float cap=p_form==2.?d.z:d.y;
    edge=max(abs(.5-length(radial)),cap);
    distancePx=edge/max(.0001,fwidth(edge));
    side=abs(radial.x)*2.;
    vec3 normal=normalize(cross(dFdx(v_position),dFdy(v_position)));
    silhouette=pow(1.-min(1.,abs(dot(normal,v_normal))),4.);
  }
  if(p_form==3.){
    edge=max(abs(.5-abs(q.x)-abs(q.y)),d.z);
    distancePx=edge/max(.0001,fwidth(edge));
  }
  bool plate=p_form==5. || p_form==7.;
  bool port=p_form==6.;
  bool hub=p_form==10.;
  float rim=1.-smoothstep(.04,plate?1.1:1.75,distancePx);
  float halo=exp(-max(edge,0.)*13.);
  float gleam=.5+.5*cos((q.x-.6*q.y+q.z)*4.);
  float pool=pow(max(0.,-q.y*2.),5.);
  vec3 base=tint*(.034+.18*top+.064*side+.041*gleam+.095*pool);
  if(hub)base+=tint*(.025+.075*top+.028*side);
  float alpha=hub?.86:1.;
  if(plate){
    alpha=.41+.28*rim+.075*halo;
    base=tint*(.045+.043*top+.026*gleam);
  }
  float shine=(port?.78:plate?.25:.63)*rim+(plate?.061:.132)*halo+.18*silhouette;
  ippSetEmission(light*((plate?.17:hub?1.38:.41)*rim+(plate?.012:.12)*halo));
  return vec4(base+light*shine,clamp(alpha,0.,1.));
}`;

const forms: Record<string, number> = {
  box: 0,
  cylinder: 1,
  circle: 2,
  diamond: 3,
  plaque: 8,
  heading: 9,
  hub: 10,
  deck: 5,
  tray: 5,
  port: 6,
  sleeve: 7,
};

// Build assets once per world. A prepared view contains no session handles.
export async function createMaterials(world: World, contract: Contract) {
  const definition = contract.encodeShaderDefinition({
    parameters: {},
    backends: {
      "glsl-es-300": {
        vertex:
          "void materialVertex(){ v_position=a_position; v_color=a_color; gl_Position=u_mvp*vec4(a_position,1.); }",
        fragment:
          "vec4 materialFragment(){ vec3 c=v_color; ippSetEmission(c*smoothstep(.35,.8,max(c.r,max(c.g,c.b)))*.25); return vec4(c,1.); }",
      },
    },
  });
  const shader = (await world.createAsset(13, definition.buffer)).source;
  const glassDefinition = contract.encodeShaderDefinition({
    parameters: { form: "f32", tint: "vec3", highlight: "vec3" },
    backends: {
      "glsl-es-300": {
        vertex:
          "void materialVertex(){ v_normal=normalize(vec3(u_mvp[0].z,u_mvp[1].z,u_mvp[2].z)); v_position=a_position; v_color=a_color; gl_Position=u_mvp*vec4(a_position,1.); }",
        fragment: spatialGlass,
      },
    },
  });
  const skins = (await world.createAsset(13, glassDefinition.buffer)).source;

  return ({
    id,
    meshes,
    glassMeshes,
    labels,
  }: ReturnType<typeof graphView>) => ({
    id,
    labels,
    meshes: [
      ...meshes.map((data, index) => ({
        batchId: "ink-" + index,
        data,
        material: { source: shader, alpha_mode: 0 },
      })),
      ...glassMeshes.map(({ data, form, index }) => ({
        batchId: form + "-" + index,
        data,
        material: {
          source: skins,
          alpha_mode: ["hub", "deck", "tray", "sleeve"].includes(form) ? 2 : 0,
          form: forms[form],
          tint: [0.117, 0.495, 0.615],
          highlight: [1, 0.64, 0.21],
        },
      })),
    ],
  });
}
export type Layer = ReturnType<Awaited<ReturnType<typeof createMaterials>>>;
