import { ShellInput } from "./shell-input.jsx";
import { symbols } from "./symbols.js";
import { cyberPaint } from "./cyber-paint.js";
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

export { palette };
export const ink = Object.fromEntries(
  Object.entries(palette).map(([k, v]) => [k, glassColor(v)]),
);

// Reuse the kit's liquid material and resource lifecycle in every world.
// Projected panels use the application's regions. Shell text controls use
// native IPP focus, editing, glyph layout, selection and pointer capture.
export function cyberGlassSkin(contract) {
  const skin = glassSkin(contract, {
    appearance: "liquid",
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
    panelOpacity: 0.98,
    reflectionStrength: 0.58,
    material: { ior: 1.47, roughness: 0.24, thickness: 0.84, edge: 0.8 },
  });
  const panel = skin.themes.panel;
  const surface = {
    ...panel,
    rows: panel.rows.map((row) => ({ ...row, outset: [0, 0] })),
  };
  const finish = (tint, light, profile) => ({
    ...surface,
    paint: (scope) => ({
      source: assetRef(scope + "/cyber"),
      tint,
      light,
      profile,
    }),
  });
  // The surrounding plate already paints the background and border.
  const hidden = new Set([
    contract.guiPaintPartIndex({ part: "focusRing" }),
    ...["idle", "hovered", "pressed", "disabled"].map((state) =>
      contract.guiPaintPartIndex({ part: "background", state }),
    ),
  ]);
  const roles = {
    composerInput: {
      ...skin.themes.textInput,
      rows: skin.themes.textInput.rows.map((row) =>
        hidden.has(row.part)
          ? {
              ...row,
              paint: false,
              opacity: 0,
              border_width: 0,
              glow_intensity: 0,
            }
          : row,
      ),
    },
    rail: finish(ink.surface, ink.accent, [0, 0, 1, -3]),
    composer: finish(ink.surface, ink.accent, [8, 0.62, 1, -4]),
    sendFacet: finish(ink.focus, ink.accent, [8, 0.58, 1, -5]),
    floating: { ...surface, paint: skin.themes.button.paint },
    key: finish(ink.surface, ink.accent, [4, 0.49, 1, 0]),
    row: finish(ink.surface, ink.neutral, [4, 0.19, 1, 0]),
    current: finish(ink.focus, ink.accent, [4, 1.15, 1, 0]),
    dialog: finish(ink.page, ink.accent, [6, 0.58, 1, -1]),
    sheet: finish(ink.page, ink.accent, [6, 0.4, 0.95, -1]),
    warmSheet: finish(ink.brass, ink.amber, [6, 0.38, 0.94, -1]),
    page: finish(ink.page, ink.accent, [3, 0.21, 1, -2]),
    field: surface,
    selected: finish(ink.accent, ink.text, [5, 0.95, 1, 1]),
    primary: finish(ink.text, ink.accent, [5, 0.98, 1, 1]),
    track: finish(ink.line, ink.neutral, [6, 0.15, 1, 0]),
    meter: finish(ink.accent, ink.amber, [6, 0.5, 1, 2]),
    emptyColumn: finish(ink.line, ink.neutral, [0, 0, 1, 3]),
    column: finish(ink.accent, ink.text, [1, 0.92, 1, 3]),
    highlight: finish(ink.amber, ink.text, [1, 0.92, 1, 3]),
  };
  return {
    ...skin,
    assetIds: [...skin.assetIds, "cyber"],
    assets: (scope) => (
      <>
        {skin.assets(scope)}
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
    themes: { ...skin.themes, ...roles },
    kit: {
      ...skin.kit,
      ...Object.fromEntries(Object.keys(roles).map((name) => [name, name])),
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

function Parts({ parts, font, icons }) {
  const kit = useGuiKit();
  return parts.map((part, i) => {
    const { x, y, label, size, layer, alpha, finish } = part;
    const [red, green, blue] =
      typeof part.color === "string"
        ? glassColor(part.color)
        : (part.color ?? [1, 1, 1]);
    const width = part.width ?? part.w,
      height = part.height ?? part.h;
    const id =
      "part-" +
      (part.image
        ? "image"
        : (finish ?? (label === undefined ? "box" : "text"))) +
      "-" +
      i;
    return (
      <Entity key={id} id={id}>
        <Style {...{ x, y, red, green, blue, layer, alpha: alpha ?? 1 }} />
        {part.image ? (
          <Picture id={id} image={part.image} width={width} height={height} />
        ) : Object.hasOwn(symbols, finish) ? (
          <Text source={icons} text={symbols[finish]} font_size={width} />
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
export function Surface({
  skin,
  contract,
  font,
  icons,
  reduced,
  parts,
  fontSize = 17,
  children,
}) {
  return (
    <SkinProvider
      contract={contract}
      skin={skin}
      font={font}
      reducedMotion={reduced}
      fontSize={fontSize}
    >
      <Parts parts={parts} font={font} icons={icons} />
      {children}
    </SkinProvider>
  );
}
export function createOverlay(host, world, contract, reduced) {
  const skin = cyberGlassSkin(contract);
  const root = createRoot(world, { host, contract });
  return {
    render: (parts, font, icons, editor) =>
      root.render(
        <Surface {...{ skin, contract, font, icons, reduced, parts }}>
          {editor && <ShellInput key={editor.id} editor={editor} font={font} />}
        </Surface>,
      ),
    close: () => root.unmount(),
  };
}
