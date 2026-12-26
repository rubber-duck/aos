import { useMemo, useRef } from "react";
import { ShellInput } from "./shell-input.jsx";
import { cyberPaint } from "./cyber-paint.js";
import { cyberTheme, finishNames } from "./cyber-theme.js";
import {
  Asset,
  Children,
  Entity,
  createRoot,
  ShaderAsset,
  PaintShader,
  assetRef,
} from "@ipp/react";
import {
  SkinProvider,
  Skin,
  Style,
  Box,
  Image,
  Text,
  Layout,
} from "@ipp/react/gui";
import { useGuiKit } from "@ipp/react/gui-kit";
import { glassSkin, glassColor } from "@ipp/react/gui-glass";
import { palette } from "../web/cyber-glass.mjs";
import { glassLight, icons as drawn } from "../web/icons.mjs";
import { FadeIn } from "./fade.jsx";
import {
  createTouch,
  Fill,
  Glint,
  Groups,
  MotionAssets,
  Touches,
} from "./motion.jsx";
import { entityOf, Unfold, useUnfold } from "./unfold.jsx";

export { palette };
export const ink = Object.fromEntries(
  Object.entries(palette).map(([k, v]) => [k, glassColor(v)]),
);

// Controls, windows and the Shell share one skin in every world. Projected
// panels use the application's regions. Shell text controls use native IPP
// focus, editing, glyph layout, selection and pointer capture.
export function cyberGlassSkin(contract) {
  const skin = cyberTheme(contract);
  const charts = glassSkin(contract, {
    palette: {
      background: palette.page,
      surface: palette.surface,
      primary: palette.accent,
      secondary: palette.neutral,
      text: palette.text,
      mutedText: palette.neutral,
      neutral: palette.neutral,
      warning: palette.amber,
      error: palette.error,
    },
    reflectionStrength: 0.58,
    material: { ior: 1.47, roughness: 0.24, thickness: 0.84, edge: 0.8 },
  });
  return {
    ...skin,
    assetIds: [...charts.assetIds, "cyber"],
    assets: (scope) => (
      <>
        {charts.assets(scope)}
        <Entity id={scope + "/cyber-material"}>
          <ShaderAsset
            id={scope + "/cyber"}
            recipe={{ presentation: true }}
            parameters={{ tint: "vec4", light: "vec4", profile: "vec4" }}
          >
            <PaintShader backend="ipp">{cyberPaint}</PaintShader>
          </ShaderAsset>
        </Entity>
      </>
    ),
    plots: (scope) => {
      const { frame2d, ...plots } = charts.plots(scope);
      const [red, green, blue] = ink.amber;
      return {
        ...plots,
        ...skin.plots(scope),
        frame2d: {
          ...frame2d,
          highlight_red: red,
          highlight_green: green,
          highlight_blue: blue,
        },
      };
    },
    kit: {
      ...skin.kit,
      ...Object.fromEntries(finishNames.map((name) => [name, name])),
    },
  };
}

// The bundled mono face has a single weight and slope. Compose a horizontal
// shear R(a)·diag(s,1/s)·R(a+π/2) in canvas space, keeping the baseline and
// glyph advance horizontal. A second strike adds weight without reflow.
const slope = 0.21;
const angle = -Math.atan2(2, slope) / 2;
const scale = Math.hypot(1, slope / 2) + slope / 2;
function StyledText({ id, font, part }) {
  const { label, size, bold, italic } = part;
  const text = <Text source={font} text={label} font_size={size} />;
  const face = (
    <>
      {text}
      {bold && (
        <Children>
          <Entity id={id + "-weight"}>
            <Style x={size * 0.055} />
            {text}
          </Entity>
        </Children>
      )}
    </>
  );
  if (!italic) return face;
  return (
    <Children>
      <Entity id={id + "-shear"}>
        <Style
          x={size * slope * 0.6}
          scale_x={scale}
          scale_y={1 / scale}
          rotation={angle}
        />
        <Children>
          <Entity id={id + "-slope"}>
            <Style rotation={angle + Math.PI / 2} />
            {face}
          </Entity>
        </Children>
      </Entity>
    </Children>
  );
}

// IPP's bitmap format: a short header, then rows of RGBA from the top left.
function encodeImage({ width, height, rgba }) {
  const bytes = new Uint8Array(16 + rgba.length);
  bytes.set([73, 80, 80, 84]);
  const header = new DataView(bytes.buffer);
  [3, width, height].forEach((n, i) => {
    header.setUint32(4 + i * 4, n, true);
  });
  bytes.set(rgba, 16);
  return bytes;
}
function Picture({ id, image, width, height }) {
  return (
    <>
      <Image source={assetRef(id + "-pixels")} width={width} height={height} />
      <Children>
        <Entity id={id + "-asset"}>
          <Asset
            id={id + "-pixels"}
            kind={2}
            data={image}
            encode={encodeImage}
          />
        </Entity>
      </Children>
    </>
  );
}

// Name the entity of each part. Counting every kind by itself keeps the name
// of a progress bar while the text around it changes. Parts that make way for
// something that opens count by themselves too.
function named(parts) {
  const counts = {};
  return parts.map((part) => {
    const kind = part.image
      ? "image"
      : (part.finish ?? (part.label === undefined ? "box" : "text"));
    const name = `${part.group ?? ""}${part.flow ? "flow" : "part"}-${kind}`;
    counts[name] = (counts[name] ?? -1) + 1;
    return { ...part, id: `${name}-${counts[name]}` };
  });
}

// The lines of an icon, and the dim glass inside its closed shapes.
export function Icon({ id, icons, name, size }) {
  const [lines, glass] = drawn[name];
  return (
    <>
      <Text source={icons} text={lines} font_size={size} />
      {glass && (
        <Children>
          <Entity id={`${id}/glass`}>
            <Style alpha={glassLight} />
            <Text source={icons} text={glass} font_size={size} />
          </Entity>
        </Children>
      )}
    </>
  );
}

// While anything on a canvas moves, IPP removes entities in a step of its own,
// after the change to the others. In between, old text would show on top of the
// new one. So a part that is no longer needed turns transparent with that change
// and waits to be used again. Scrolling makes and removes less this way.
const most = 400;
const reusable = ({ image, finish }) =>
  !image && finish !== "run" && finish !== "glint";
function usePool(parts) {
  const pool = useRef(parts);
  return useMemo(() => {
    const used = new Set(parts.map((part) => part.id));
    const spare = pool.current
      .filter((part) => !used.has(part.id) && reusable(part))
      .slice(0, most)
      .map((part) => (part.alpha === 0 ? part : { ...part, alpha: 0 }));
    pool.current = [...parts, ...spare];
    return pool.current;
  }, [parts]);
}

function Parts({ font, icons, contract, reduced, ...props }) {
  const kit = useGuiKit();
  const parts = usePool(props.parts);
  return parts.map((part) => {
    const { id, x, y, label, size, layer, alpha, finish } = part;
    const symbol = Object.hasOwn(drawn, finish);
    // A finish has its own colors, and the part's would tint them.
    const [red, green, blue] =
      finish === "run"
        ? ink.accent
        : part.color === undefined || (finish && !symbol)
          ? [1, 1, 1]
          : typeof part.color === "string"
            ? glassColor(part.color)
            : part.color;
    const width = part.width ?? part.w,
      height = part.height ?? part.h;
    const moving = { id, width, height, contract, reduced };
    return (
      <Entity key={id} id={id}>
        <Style
          {...{ x, y, red, green, blue, layer, alpha: alpha ?? 1 }}
          {...(finish === "glint" && {
            clipped: true,
            clip_max_x: width,
            clip_max_y: height,
          })}
        />
        {part.image ? (
          <Picture id={id} image={part.image} width={width} height={height} />
        ) : symbol ? (
          <Icon {...{ id, icons, name: finish, size: width }} />
        ) : finish === "run" ? (
          <Fill {...moving} />
        ) : finish === "glint" ? (
          <Glint {...moving} theme={kit.theme(finish)} />
        ) : finish ? (
          <>
            <Layout kind={0} width={width} height={height} />
            <Skin theme={kit.theme(finish)} />
          </>
        ) : label === undefined ? (
          <Box
            width={width}
            height={height}
            radius_x={part.radius ?? 0}
            radius_y={part.radius ?? 0}
          />
        ) : part.bold || part.italic ? (
          <StyledText id={id} font={font} part={part} />
        ) : (
          <Text source={font} text={label} font_size={size} />
        )}
      </Entity>
    );
  });
}
// With the `world` of an application, the content fades in on its floor.
// `touch` says which controls are being touched, and `extra` which entities
// besides the parts belong to one. `flow` lists what can open on this page.
export function Surface({
  skin,
  contract,
  font,
  icons,
  reduced,
  parts,
  fontSize = 17,
  children,
  world,
  touch,
  extra,
  flow,
}) {
  const placed = useMemo(() => named(parts), [parts]);
  const moved = useMemo(() => placed.filter((part) => part.flow), [placed]);
  const unfold = useUnfold(moved, flow, moved[0]?.group, reduced);
  const draw = (parts, key) => (
    <Parts key={key} parts={parts} {...{ font, icons, contract, reduced }} />
  );
  const content = (
    <>
      <MotionAssets contract={contract} />
      <Groups parts={placed} contract={contract} reduced={reduced}>
        {(group) => (
          <>
            {draw(group.filter((part) => !part.flow))}
            {group.some((part) => part.flow) && (
              <Unfold {...{ unfold, draw }} />
            )}
          </>
        )}
      </Groups>
      {children}
      {touch && (
        <Touches
          {...{ touch, extra, reduced, flow }}
          parts={placed}
          entity={(part) =>
            part.flow ? entityOf(unfold.layers.at(-1), part) : part.id
          }
        />
      )}
    </>
  );
  return (
    <SkinProvider
      contract={contract}
      skin={skin}
      font={font}
      reducedMotion={reduced}
      fontSize={fontSize}
    >
      {world ? (
        <FadeIn {...{ contract, world, reduced }}>{content}</FadeIn>
      ) : (
        content
      )}
    </SkinProvider>
  );
}
export function createOverlay(host, world, contract, reduced) {
  const skin = cyberGlassSkin(contract);
  const root = createRoot(world, { host, contract });
  const touch = createTouch();
  return {
    touch: touch.set,
    render: (parts, font, icons, editor) =>
      root.render(
        <Surface {...{ skin, contract, font, icons, reduced, parts, touch }}>
          {editor && <ShellInput key={editor.id} editor={editor} font={font} />}
        </Surface>,
      ),
    close() {
      touch.close();
      return root.unmount();
    },
  };
}
