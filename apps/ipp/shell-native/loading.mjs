// The loading screen of the native client. IPP draws the same mark as the
// browser's loading.mjs, here as real glass in a World of its own.
import * as contract from "../ipp/generated.js";
import { palette } from "../cyber-glass.mjs";
import {
  ground,
  homeView,
  idleSeconds,
  tileSize,
  viewMiddle,
} from "../ground.mjs";
import {
  cell,
  colors,
  feet,
  isLevel,
  lean,
  leansBack,
  logoBase,
  logoPose,
  logoProgress,
  parts,
  row,
  size,
} from "../logo.mjs";

const {
  Camera,
  CustomMaterial,
  DynamicProperty,
  Entity,
  LookAt,
  MeshInstance,
  Transform,
} = contract;

const bloom = 0.62;
const orthographic = 1;
const linear = (hex) =>
  [1, 3, 5].map((i) => {
    const n = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  });
const glsl = (numbers) =>
  `vec${numbers.length}(${numbers.map((n) => n.toFixed(5))})`;

// The color lanes of a vertex hold where it is on its face and which face.
// Lines are measured in pixels, so they stay sharp at every size.
const faces = {
  front: 1,
  back: 2,
  side: 3,
  openFront: 4,
  openBack: 5,
  sky: 6,
  // A side along a level edge. Its tiles are columns, not rows.
  ledge: 7,
};
const fragment = `
vec2 pixelSpan(vec2 p) {
  vec2 dx=dFdx(p),dy=dFdy(p);
  return max(vec2(.00001),sqrt(dx*dx+dy*dy));
}
float stroke(float pixels, float width) {
  return 1.-smoothstep(width-.6,width+.6,pixels/p_pixel);
}
// What the ground of the World is written with.
float p_idle=0.;
const float p_lost=0.;
float spot(float distance, float radius) {
  float d=distance/radius;
  return exp(-d*d);
}
float hash(vec2 p) {
  return fract(52.982*fract(dot(p,vec2(.06711056,.00583715))));
}
${ground((name) => glsl(linear(palette[name])))}
vec4 materialFragment() {
  float face=floor(v_color.z*8.+.5);
  vec3 page=${glsl(linear(colors.page))};
  if(face==${faces.sky}.) {
    // The World's ground in its home view. Its light calms down until it is
    // as in the first picture of the Shell, whose clock starts at 0.
    vec2 cells=p_origin.xy+gl_FragCoord.x/p_pixel*p_axes.xy+gl_FragCoord.y/p_pixel*p_axes.zw;
    vec2 from=floor(cells)+.5-p_origin.zw;
    vec4 ring=(vec4(length(from)*${cell.toFixed(4)})-p_radius)/9.;
    vec4 near=vec4(${feet.map((n) => n.toFixed(3))})-from.x;
    float glow=dot(p_wave,exp(-ring*ring))+.8*dot(p_light,exp(-(near*near+from.y*from.y)/5.));
    groundEye=p_eye;
    vec3 still=p_calm>0.?ground(cells,p_ray,glow):vec3(0.);
    if(p_calm>=1.) return vec4(still,1.);
    p_idle=p_clock;
    return vec4(mix(page,mix(ground(cells,p_ray,glow),still,p_calm),p_shown),1.);
  }
  vec2 at=v_color.xy;
  vec2 unit=pixelSpan(at);
  vec2 low=at/unit,high=(1.-at)/unit;
  bool side=face==${faces.side}. || face==${faces.ledge}.;
  // Two quads share this side. It is inside the part, not an edge.
  if(face==${faces.openFront}. || face==${faces.openBack}.) low.x=1e4;
  float edge=min(min(low.x,low.y),min(high.x,high.y));
  float back=face==${faces.back}. || face==${faces.openBack}.?1.:0.;
  float core=stroke(edge,mix(side?.6:1.2,.5,back));
  float halo=.07*exp(-edge/(p_pixel*5.))*(1.-back);
  float strength=.2+.8*p_lit;
  // The part is built of the tiles of the ground. Their columns lean with its
  // strokes. See the lattice in logo.mjs.
  float up=v_position.y;
  float across=${(size.width / 2).toFixed(2)}+(p_form>1.5?-v_position.x:v_position.x)-${lean.toFixed(5)}*up;
  vec2 cells=vec2(across/${cell.toFixed(4)},up/${row.toFixed(4)})+${((1 - tileSize) / 2).toFixed(3)};
  if(side) cells=vec2(face==${faces.ledge}.?cells.x:cells.y,at.y*2.);
  vec2 pixel=pixelSpan(cells);
  vec2 inset=(${(tileSize / 2).toFixed(3)}-abs(fract(cells)-.5))/pixel;
  float inner=min(inset.x,inset.y);
  float tile=clamp(inner+.5,0.,1.);
  float rim=tile*clamp(1.6*p_pixel-inner,0.,1.);
  p_idle=p_clock;
  float level=tileLevel(floor(cells)+vec2(9.*p_form,face));
  level*=level;
  // Tiles too small to tell apart melt into even glass.
  float near=(1.-smoothstep(.15,.38,max(pixel.x,pixel.y)))*(1.-back)*(side?.55:1.);
  float plate=near*strength*(tile*(.01+.07*level)+rim*(.1+.5*level));
  float body=.006+.012*p_lit+.09*p_flash;
  vec3 color=mix(p_tint,vec3(1.),.25*core*p_lit);
  ippSetEmission(color*core*p_lit*(.2+p_flash)*(1.-.8*back)*(1.-p_solid));
  float light=min(1.,body+core*strength*mix(1.,.35,back)+plate*(1.-core)+halo*p_lit+p_flash*.3*core);
  // Dark glass, like the cubes: it dims what is behind it.
  float dark=.34*(1.-back*.5);
  float alpha=(light+dark*(1.-light))*p_shown;
  color=mix(${glsl(linear(palette.deck))}*.6,color,light/max(.001,light+dark*(1.-light)));
  // It lands as the flat logo: only the front, in one color.
  float front=face==${faces.front}. || face==${faces.openFront}.?1.:0.;
  return vec4(mix(color,p_tint,p_solid),mix(alpha,front,p_solid));
}`;

function mesh(quads) {
  const bytes = new DataView(new ArrayBuffer(16 + quads.length * 120));
  // Both sides of the glass are visible.
  const order = [0, 1, 2, 0, 2, 3, 0, 2, 1, 0, 3, 2];
  bytes.setUint32(0, 0x4950504d);
  [1, quads.length * 4, quads.length * order.length].forEach((n, i) => {
    bytes.setUint32(4 + i * 4, n, true);
  });
  let at = 16;
  const lanes = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  for (const { corners, face } of quads)
    corners.forEach((corner, i) => {
      for (const n of [...corner, ...lanes[i], face / 8]) {
        bytes.setFloat32(at, n, true);
        at += 4;
      }
    });
  quads.forEach((_, i) => {
    for (const n of order) {
      bytes.setUint16(at, i * 4 + n, true);
      at += 2;
    }
  });
  return bytes.buffer;
}
// One unit deep. The scale of its entity gives it the depth of the moment.
function glass({ corners, facets }) {
  const place = (z) =>
    corners.map(([x, y]) => [x - size.width / 2, size.height - y, z]);
  const front = place(0.5),
    back = place(-0.5);
  const plate = (points, face) =>
    (facets ?? [[0, 1, 2, 3]]).map((quad) => ({
      corners: quad.map((i) => points[i]),
      face: facets ? face + faces.side : face,
    }));
  return mesh([
    ...plate(back, faces.back),
    ...corners.map((_, i) => {
      const j = (i + 1) % corners.length;
      return {
        corners: [front[i], front[j], back[j], back[i]],
        face: isLevel(corners[i], corners[j]) ? faces.ledge : faces.side,
      };
    }),
    ...plate(front, faces.front),
  ]);
}

/**
 * Where on the World's ground each pixel looks, for a `view` of the Shell.
 * Its camera has no perspective, so one step per axis covers the screen.
 */
function groundUnder({ width, height }, [x, y, z, yaw, pitch, tall]) {
  const [a, b] = [yaw, pitch].map((n) => (n * Math.PI) / 180);
  const unit = tall / height;
  // Follow the camera's direction from a point on its plane down to 0.
  const down = ([x, y, z]) => {
    const t = y / Math.tan(b);
    return [x - t * Math.sin(a), z - t * Math.cos(a)];
  };
  const right = down([unit * Math.cos(a), 0, -unit * Math.sin(a)]);
  const up = down([
    -unit * Math.sin(a) * Math.sin(b),
    unit * Math.cos(b),
    -unit * Math.cos(a) * Math.sin(b),
  ]);
  const middle = down([x, y, z]);
  const corner = middle.map(
    (n, i) => n - (right[i] * width) / 2 - (up[i] * height) / 2,
  );
  return { corner, axes: [...right, ...up] };
}

// The Shell selects its own view of the window as soon as it can draw.
function taken(error) {
  if (error.reason !== "staleView") throw error;
}

/**
 * Show the mark on `display` until the Shell has drawn its first frame. IPP
 * must know the size of the window first, so this starts with `resize`.
 */
export function nativeLoading(client, display) {
  const progress = logoProgress();
  const begun = performance.now();
  const now = () => (performance.now() - begun) / 1000;
  const landed = Promise.withResolvers();
  let area,
    view,
    running,
    stopped = false;

  async function run() {
    const { reference } = await client.createWorld({
      temporary: true,
      selectedSystems: [
        "ipp.asset-dependencies",
        "ipp.hierarchy",
        "ipp.look-at",
        "ipp.final-propagation",
        "ipp.geometry",
        "ipp.camera",
        "ipp.render",
      ],
    });
    const world = await client.openWorld(reference);
    const send = async (commands) => {
      const result = await world.batch(commands);
      if (!result.ok) throw Error(result.error.reason);
      return result;
    };
    try {
      const definition = contract.encodeShaderDefinition({
        parameters: {
          tint: "vec3",
          form: "f32",
          lit: "f32",
          flash: "f32",
          shown: "f32",
          pixel: "f32",
          solid: "f32",
          radius: "vec4",
          wave: "vec4",
          light: "vec4",
          clock: "f32",
          calm: "f32",
          origin: "vec4",
          axes: "vec4",
          // Where the World's camera looks, and which way.
          eye: "vec3",
          ray: "vec3",
        },
        backends: { "glsl-es-300": { fragment } },
      });
      const shader = (await world.createAsset(13, definition.buffer)).source;
      // IPP draws a red stand-in until it has compiled the shader.
      const compiled = new Promise((resolve, reject) => {
        world.onResourceChange((resource) => {
          if (resource.source !== shader) return;
          if (resource.status === "loaded") resolve();
          if (resource.status === "failed") reject(Error(resource.error));
        });
      });
      compiled.catch(() => {});
      // A box around everywhere the camera goes.
      const far = 5000;
      const sky = (...corners) => ({ face: faces.sky, corners });
      const around = mesh(
        [-far, far].flatMap((n) => [
          sky([n, -far, -far], [n, far, -far], [n, far, far], [n, -far, far]),
          sky([-far, n, -far], [far, n, -far], [far, n, far], [-far, n, far]),
          sky([-far, -far, n], [far, -far, n], [far, far, n], [-far, far, n]),
        ]),
      );
      const set = (id, name, value) =>
        DynamicProperty.set(Entity.symbol(id), CustomMaterial.id, name, value);
      const { f32, vec3, vec4 } = contract;
      const commands = [];
      const shapes = [
        { name: "ground", data: around, tint: colors.cyan, form: 0 },
        ...parts.map((part) => ({
          name: part.name,
          data: glass(part),
          tint: part.name === "spark" ? colors.amber : colors.cyan,
          form: leansBack(part.name) ? 2 : 1,
        })),
      ];
      for (const [i, { name, data, tint, form }] of shapes.entries()) {
        const { source } = await world.createAsset(1, data);
        const entity = Entity.alias(i);
        commands.push(
          Entity.create(i, { symbolicId: name }),
          Transform.insert(entity, {}),
          MeshInstance.insert(entity, { source }),
          CustomMaterial.insert(entity, {
            source: shader,
            alpha_mode: form ? 2 : 0,
          }),
          ...Object.entries({
            tint: vec3(linear(tint)),
            form: f32(form),
            lit: f32(0),
            flash: f32(0),
            shown: f32(0),
            pixel: f32(area.dpr),
            solid: f32(0),
            radius: vec4(0, 0, 0, 0),
            wave: vec4(0, 0, 0, 0),
            light: vec4(0, 0, 0, 0),
            clock: f32(0),
            calm: f32(0),
            origin: vec4(0, 0, 0, 0),
            axes: vec4(0, 0, 0, 0),
            eye: vec3(0, 0, 1),
            ray: vec3(0, -1, 0),
          }).map(([key, value]) =>
            DynamicProperty.set(entity, CustomMaterial.id, key, value),
          ),
        );
      }
      const camera = Entity.alias(shapes.length);
      commands.push(
        Entity.create(shapes.length, { symbolicId: "camera" }),
        Transform.insert(camera, {}),
        Camera.insert(camera, {
          near: 1,
          far: 4 * far,
          bloom,
          projection: orthographic,
          ortho_height: 1,
        }),
        LookAt.insert(camera, { enabled: true, has_point: true }),
      );
      function update() {
        const { drawn, levels, flashes, working, waves, flight, gone } =
          progress.at(now());
        const { width, height, dpr } = area;
        const pose = logoPose(area, flight);
        const { unit, place } = pose;
        const [a, b] = [pose.yaw, pose.pitch].map((n) => (n * Math.PI) / 180);
        const [ca, sa, cb, sb] = [a, b].flatMap((n) => [
          Math.cos(n),
          Math.sin(n),
        ]);
        // Look past the mark, so that its middle ends up at its place.
        const [right, up] = [
          (width / 2 - place[0]) / unit,
          (place[1] - height / 2) / unit,
        ];
        const look = [
          right * ca - up * sa * sb,
          size.height / 2 + up * cb,
          -right * sa - up * ca * sb,
        ];
        const eyes = Entity.symbol("camera");
        const lit = levels.map((level, i) =>
          i === working ? 0.2 + 0.15 * Math.sin(now() * 5) : level,
        );
        const four = (values) => vec4([0, 1, 2, 3].map((i) => values[i] ?? 0));
        const home = homeView(width, height);
        const under = groundUnder(area, home);
        const [yaw, pitch] = [home[3], home[4]].map((n) => (n * Math.PI) / 180);
        return [
          Transform.setX(eyes, look[0] + 200 * sa * cb),
          Transform.setY(eyes, look[1] + 200 * sb),
          Transform.setZ(eyes, look[2] + 200 * ca * cb),
          LookAt.setPoint_x(eyes, look[0]),
          LookAt.setPoint_y(eyes, look[1]),
          LookAt.setPoint_z(eyes, look[2]),
          Camera.setOrtho_height(eyes, height / unit),
          Camera.setBloom(eyes, bloom * (1 - pose.solid)),
          set("ground", "shown", f32(drawn)),
          set("ground", "calm", f32(gone)),
          set("ground", "clock", f32((now() / idleSeconds) % 1)),
          set("ground", "pixel", f32(dpr)),
          set("ground", "radius", four(waves.map((w) => w.radius))),
          set("ground", "wave", four(waves.map((w) => w.strength))),
          set(
            "ground",
            "light",
            four(lit.map((n, i) => (1 - gone) * (n + flashes[i]))),
          ),
          set("ground", "origin", vec4([...under.corner, ...logoBase(area)])),
          set("ground", "axes", vec4(under.axes)),
          set("ground", "eye", vec3(...viewMiddle(home), home[5])),
          set(
            "ground",
            "ray",
            vec3(
              -Math.sin(yaw) * Math.cos(pitch),
              -Math.sin(pitch),
              -Math.cos(yaw) * Math.cos(pitch),
            ),
          ),
          ...parts.flatMap(({ name }, i) => [
            Transform.setSz(Entity.symbol(name), Math.max(0.01, pose.depth)),
            set(name, "shown", f32(drawn)),
            set(name, "solid", f32(pose.solid)),
            set(name, "pixel", f32(dpr)),
            set(name, "clock", f32((now() / idleSeconds) % 1)),
            set(name, "lit", f32(lit[i])),
            set(name, "flash", f32(flashes[i])),
          ]),
        ];
      }
      const { aliases } = await send(commands);
      await send(update());
      await compiled;
      const { id } = aliases.find(({ alias }) => alias === shapes.length);
      const output = await client.bindOutput(reference, id, "camera");
      const surface = await client.presentation.surface();
      let shown, sequence;
      while (!stopped) {
        const scale = Math.min(
          area.dpr,
          surface.maxWidth / area.width,
          surface.maxHeight / area.height,
        );
        const viewport = {
          width: Math.max(1, Math.round(area.width * scale)),
          height: Math.max(1, Math.round(area.height * scale)),
          devicePixelRatio: scale,
        };
        if (!view) {
          const binding = await client.setRootOutput(output, viewport);
          view = await client.presentation.select(surface, binding);
        } else if (shown !== area)
          view = await client.presentation.resize(view, viewport);
        shown = area;
        const there = progress.landed(now());
        await send(update());
        if (display.capture) {
          const frame = await client.presentation.capture(view, {
            afterOutputs: [output],
            afterSequence: sequence,
          });
          sequence = frame.sequence;
          if (!stopped) display.show({ pixels: frame.pixels, viewport });
        }
        if (there) landed.resolve();
        await new Promise((resolve) => setTimeout(resolve, 16));
      }
    } catch (error) {
      taken(error);
    } finally {
      if (view) {
        await client.presentation.clear(view).catch(taken);
        await client.clearRootOutput(view.binding);
      }
      await world.close();
      await client.destroyWorld(reference);
    }
  }
  return {
    resize(next) {
      area = next;
      // The Shell opens with or without it.
      running ??= run()
        .catch((error) => {
          if (!stopped) console.error(`Loading screen: ${error.message}`);
        })
        .finally(landed.resolve);
    },
    /** `count` of the four steps are finished. */
    reach: (count) => progress.reach(count, now()),
    /**
     * The Shell is ready. The last part lights and the mark flies to the
     * rectangle `to`. Resolves when it is there, or cannot get there in time.
     * The Shell opens on the same ground, so nothing else has to change.
     */
    async land(to) {
      if (!running || stopped || !to) return;
      progress.land(to, now());
      const late = setTimeout(landed.resolve, 3000);
      await landed.promise;
      clearTimeout(late);
    },
    /** Stop drawing. IPP lets go of the World in the background. */
    close() {
      stopped = true;
    },
  };
}
