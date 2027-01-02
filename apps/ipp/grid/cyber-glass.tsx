import { type ReactNode, useMemo, useRef } from "react";
import { KeyTarget, ShellInput } from "./shell-input.tsx";
import { cyberPaint } from "./cyber-paint.ts";
import {
  cyberTheme,
  type Finish,
  finishNames,
  groundOf,
  isMeter,
  type Kit,
  paintName,
} from "./cyber-theme.ts";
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
import { type GuiKitColor, useGuiKit } from "@ipp/react/gui-kit";
import { glassSkin, glassColor } from "@ipp/react/gui-glass";
import {
  atNight,
  beacons,
  colorsOf,
  hushed,
  palette,
} from "../web/cyber-glass.mjs";
import { gasLight, glows, iconGlows, icons as drawn } from "../web/icons.mjs";
import { FadeIn } from "./fade.tsx";
import {
  Bar,
  Cells,
  createLevels,
  FocusLine,
  Ground,
  Lead,
  type Levels,
  VoiceMeter,
} from "./ground.tsx";
import { fontOf, Letters } from "./letters.tsx";
import { type Look, useLook, useNeon } from "./look.ts";
import { markOf } from "./marks.ts";
import { createTouch, Groups, MotionAssets, Touches } from "./motion.tsx";
import { neonPaint } from "./neon-paint.ts";
import type {
  Color,
  FocusPart,
  LeadPart,
  NamedPart,
  PagePart,
  Part,
  Pixels,
} from "./parts.ts";
import type { Contract, Host, World } from "./types.ts";
import { entityOf, type Flow, Unfold, useUnfold } from "./unfold.tsx";

export { palette };
type Tone = keyof typeof palette;
type Colors = Readonly<Record<Tone, string>>;
/** The colors of a chart that say nothing urgent, as they are with the beacon. */
const hushedText = (colors: Colors) =>
  Object.fromEntries(
    (["agent", "neutral", "text"] as const).map((name) => [
      name,
      `#${[1, 3, 5]
        .map((i) => Number.parseInt(colors[name].slice(i, i + 2), 16))
        .map((n) => Math.round(n * hushed ** (1 / 2.2)))
        .map((n) => n.toString(16).padStart(2, "0"))
        .join("")}`,
    ]),
  );
const linear = (colors: Colors) =>
  Object.fromEntries(
    Object.entries(colors).map(([k, v]) => [k, glassColor(v)]),
  ) as Record<Tone, GuiKitColor>;
/**
 * The colors of text and fills, as linear channels. They are those of the plain
 * look, also in the neon one. What draws them takes the others with `shownIn`.
 */
export const ink = linear(palette);
const night = linear(colorsOf(true).palette);
const nightInk = new Map(
  (Object.entries(ink) as [Tone, GuiKitColor][]).map(([name, tone]) => [
    tone.join(),
    night[name],
  ]),
);
const loud = new Set(
  [...(beacons as Set<Tone>)].flatMap((name) => [
    ink[name].join(),
    night[name].join(),
  ]),
);
const dimmed = (color: readonly number[]) =>
  color.map((n, i) => (i < 3 && !loud.has(color.join()) ? n * hushed : n));
/** The channels of a color, an `ink` or a hex string, as a look shows it. */
export function shownIn(
  { neon, beacon }: Pick<Look, "neon" | "beacon">,
  color: Color,
) {
  const shown: readonly number[] =
    typeof color === "string"
      ? glassColor(neon ? atNight(color) : color)
      : (neon && nightInk.get(color.join())) || color;
  return beacon ? dimmed(shown) : shown;
}

// Controls, windows and the Shell share one skin in every world. Projected
// panels use the application's regions. Shell text controls use native IPP
// focus, editing, glyph layout, selection and pointer capture.
export function cyberGlassSkin(contract: Contract) {
  const made = new Map<string, ReturnType<typeof skinOf>>();
  const plain = { neon: false, beacon: false, glow: 1 };
  /** The same for another look. */
  function of(look: Look) {
    const name = JSON.stringify(look);
    const known = made.get(name);
    if (known) return known;
    const skin = skinOf(contract, look);
    made.set(name, skin);
    return skin;
  }
  return { ...of(plain), of };
}
export type CyberSkin = ReturnType<typeof cyberGlassSkin>;
/** The skin for the look that AOS has right now. */
export const useSkin = (skin: Pick<CyberSkin, "of">) => skin.of(useLook());

type Plots = ReturnType<NonNullable<ReturnType<typeof glassSkin>["plots"]>>;
function skinOf(contract: Contract, look: Look) {
  const { neon, beacon } = look;
  const skin = cyberTheme(contract, look);
  const colors: Colors = colorsOf(neon).palette;
  const palette = beacon ? { ...colors, ...hushedText(colors) } : colors;
  const name = paintName(neon);
  const charts = glassSkin(contract, {
    palette: {
      background: palette.page,
      surface: palette.surface,
      // What an agent shows has its light, and so do its numbers.
      primary: palette.agent,
      secondary: palette.neutral,
      text: palette.text,
      mutedText: palette.neutral,
      neutral: palette.neutral,
      warning: palette.text,
      error: palette.error,
    },
    reflectionStrength: 0.58,
    material: { ior: 1.47, roughness: 0.24, thickness: 0.84, edge: 0.8 },
  });
  return {
    ...skin,
    assetIds: [...(charts.assetIds ?? []), name],
    assets: (scope: string) => (
      <>
        {charts.assets?.(scope)}
        <Entity id={`${scope}/${name}-material`}>
          <ShaderAsset
            id={`${scope}/${name}`}
            recipe={{ presentation: true }}
            parameters={{ tint: "vec4", light: "vec4", profile: "vec4" }}
          >
            <PaintShader backend="ipp">
              {neon ? neonPaint : cyberPaint}
            </PaintShader>
          </ShaderAsset>
        </Entity>
      </>
    ),
    plots: (scope: string) => {
      const { frame2d, ...plots }: Plots = charts.plots?.(scope) ?? {};
      const [red, green, blue] = ink.accent;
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

// The faces have a single weight and no slope. Compose a horizontal shear
// R(a)·diag(s,1/s)·R(a+π/2) in canvas space, keeping the baseline and glyph
// advance horizontal. A second strike adds weight without reflow.
const slope = 0.21;
const angle = -Math.atan2(2, slope) / 2;
const scale = Math.hypot(1, slope / 2) + slope / 2;
function StyledText({
  id,
  font,
  part,
}: {
  id: string;
  font: string;
  part: NamedPart;
}) {
  const { label = "", size = 0, face: name, bold, italic } = part;
  const text = <Letters {...{ font, size }} text={label} face={name} />;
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
function encodeImage({ width, height, rgba }: Pixels) {
  const bytes = new Uint8Array(16 + rgba.length);
  bytes.set([73, 80, 80, 84]);
  const header = new DataView(bytes.buffer);
  [3, width, height].forEach((n, i) => {
    header.setUint32(4 + i * 4, n, true);
  });
  bytes.set(rgba, 16);
  return bytes;
}
function Picture({
  id,
  image,
  width,
  height,
}: {
  id: string;
  image: Pixels;
  width: number;
  height: number;
}) {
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
// something that opens count by themselves too. A `key` says what a part is
// about, so its light stays with that when a list changes.
function named(parts: Part[]) {
  const counts: { [name: string]: number } = {};
  return parts.map((given) => {
    const part = given.finish === "mark" ? markOf(given) : given;
    const kind = part.image
      ? "image"
      : (part.finish ?? (part.label === undefined ? "box" : "text"));
    const name = `${part.group ?? ""}${part.flow ? "flow" : "part"}-${kind}${part.key === undefined ? "" : `-${part.key}`}`;
    counts[name] = (counts[name] ?? -1) + 1;
    // None of them is a "mark" any more.
    return { ...part, id: `${name}-${counts[name]}` } as NamedPart;
  });
}

// The tubes of an icon, and the gas inside its closed shapes. In the neon look
// the icon of a button also lights up the air around it.
export function Icon({
  id,
  icons,
  name,
  size,
}: {
  id: string;
  /** The font with all icons. */
  icons?: string;
  name: string;
  size: number;
}) {
  const neon = useNeon();
  const [tubes, gas] = drawn[name];
  const air = (neon && iconGlows[name]) || [];
  return (
    <>
      <Text source={icons} text={tubes} font_size={size} />
      {(gas || air.length > 0) && (
        <Children>
          {gas && (
            <Entity id={`${id}/gas`}>
              <Style alpha={gasLight} />
              <Text source={icons} text={gas} font_size={size} />
            </Entity>
          )}
          {air.map((text, i) => (
            <Entity key={text} id={`${id}/air-${i}`}>
              <Style {...airTone} alpha={glows[i][1]} />
              <Text source={icons} text={text} font_size={size} />
            </Entity>
          ))}
        </Children>
      )}
    </>
  );
}
// The color of an icon is that of its tube. What glows around it has some of the
// color of the glass, also if the tube is white.
const [red, green, blue] = night.cold.map(
  (n, _, all) => 0.55 * (n / Math.max(...all.slice(0, 3))) + 0.45,
);
const airTone = { red, green, blue };

// While anything on a canvas moves, IPP removes entities in a step of its own,
// after the change to the others. In between, old text would show on top of the
// new one. So a part that is no longer needed turns transparent with that change
// and waits to be used again. Scrolling makes and removes less this way.
const most = 400;
const reusable = ({ image, finish }: NamedPart) => !image && finish !== "cells";
function usePool(parts: NamedPart[]) {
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

const isIcon = (finish?: string): finish is `${string}Icon` =>
  Object.hasOwn(drawn, finish ?? "");
const hasVoice = (
  part: NamedPart,
): part is NamedPart & { finish: Finish; voice: string } =>
  !!part.voice && part.finish !== undefined;
type PartsProps = {
  font: string;
  icons?: string;
  reduced: boolean;
  levels?: Levels;
  parts: NamedPart[];
};
function Parts({ font, icons, reduced, levels, ...props }: PartsProps) {
  const kit: Kit = useGuiKit();
  const look = useLook();
  const parts = usePool(props.parts);
  return parts.map((part) => {
    const { id, x, y, label, size, layer, alpha, finish } = part;
    const symbol = isIcon(finish);
    // A finish has its own colors, and the part's would tint them.
    const [red, green, blue] =
      part.color === undefined || (finish && !symbol)
        ? [1, 1, 1]
        : shownIn(part.loud ? { ...look, beacon: false } : look, part.color);
    const width = part.width ?? part.w ?? 0,
      height = part.height ?? part.h ?? 0;
    const flat = { id, part, width, height, reduced };
    return (
      <Entity key={id} id={id}>
        <Style {...{ x, y, red, green, blue, layer, alpha: alpha ?? 1 }} />
        {part.image ? (
          <Picture id={id} image={part.image} width={width} height={height} />
        ) : symbol ? (
          <Icon {...{ id, icons, name: finish, size: width }} />
        ) : finish === "cells" ? (
          <Cells {...flat} />
        ) : isMeter(part) ? (
          <Bar {...flat} part={part} />
        ) : hasVoice(part) ? (
          <VoiceMeter {...flat} part={part} levels={levels} />
        ) : groundOf(part) ? (
          <Ground {...flat} />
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
          <Letters {...{ font, size }} text={label} face={part.face} />
        )}
      </Entity>
    );
  });
}
// The beacon leaves the words on what it leaves, or else they would be hard to
// read there: what waits for the user or failed, and what the user has opened.
const opened = /^(menu|dialog|notice|card|tip):/;
const calls = ({ finish, press }: Part) =>
  finish === "flag" || finish === "attention" || press === "failed";
function withLoud(parts: Part[]) {
  const grounds = parts.filter(calls);
  const on =
    ({ x, y }: Part) =>
    (ground: Part) =>
      x >= ground.x &&
      y >= ground.y &&
      x <= ground.x + (ground.width ?? ground.w ?? 0) &&
      y <= ground.y + (ground.height ?? ground.h ?? 0);
  return parts.map((part) =>
    part.color !== undefined &&
    (opened.test(part.group ?? "") || grounds.some(on(part)))
      ? { ...part, loud: true }
      : part,
  );
}
/** How far the parts reach, with room for a line around the last one. */
function extentOf(parts: PagePart[]) {
  const far = (at: "x" | "y", size: "width" | "height", short: "w" | "h") =>
    12 +
    Math.max(
      ...parts.map((part) => part[at] + (part[size] ?? part[short] ?? 0)),
    );
  return { width: far("x", "width", "w"), height: far("y", "height", "h") };
}
/** What is on no rectangle of its own, but anywhere on the page. */
const onPage = (part: PagePart): part is FocusPart | LeadPart =>
  part.finish === "focus" || part.finish === "lead";
// With the `world` of an application, the content fades in on its floor.
// `touch` says which controls are being touched. `flow` lists what can open on
// this page. One part can have the finish "focus": its rectangle is what has the
// focus on this page, and `of` tells which thing that is. `face` is that of the
// children.
export function Surface({
  skin,
  contract,
  font,
  icons,
  reduced,
  parts,
  fontSize = 17,
  face,
  children,
  world,
  touch,
  levels,
  flow,
}: {
  skin: CyberSkin;
  contract: Contract;
  font: string;
  icons?: string;
  reduced: boolean;
  parts: PagePart[];
  fontSize?: number;
  face?: Part["face"];
  children?: ReactNode;
  world?: World;
  touch?: ReturnType<typeof createTouch>;
  levels?: Levels;
  flow?: Flow;
}) {
  const placed = useMemo(
    () => named(withLoud(parts.filter((part) => !onPage(part)))),
    [parts],
  );
  const shown = useSkin(skin);
  const focus = parts.find((part) => part.finish === "focus");
  const leads = parts.filter((part) => part.finish === "lead");
  const look = useLook();
  const moved = useMemo(() => placed.filter((part) => part.flow), [placed]);
  const unfold = useUnfold(moved, flow, moved[0]?.group, reduced);
  const draw = (parts: NamedPart[], key?: string) => (
    <Parts key={key} parts={parts} {...{ font, icons, reduced, levels }} />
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
      {focus && (
        <FocusLine
          id="focus-line"
          at={focus}
          layer={focus.layer}
          {...extentOf(parts)}
          reduced={reduced}
        />
      )}
      {leads.map((part) => (
        <Lead
          key={part.key}
          id={`lead-${part.key}`}
          color={shownIn(look, part.color)}
          {...{ part, contract, reduced }}
        />
      ))}
      {touch && (
        <Touches
          {...{ touch, reduced }}
          parts={placed}
          entity={(part) =>
            part.flow
              ? entityOf(unfold.layers[unfold.layers.length - 1], part)
              : part.id
          }
        />
      )}
    </>
  );
  return (
    <SkinProvider
      contract={contract}
      skin={shown}
      font={fontOf(font, face)}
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
type Editor = Parameters<typeof ShellInput>[0]["editor"];
export function createOverlay(
  host: Host,
  world: World,
  contract: Contract,
  reduced: boolean,
) {
  const skin = cyberGlassSkin(contract);
  const root = createRoot(world, { host, contract });
  const touch = createTouch();
  const levels = createLevels();
  const shared = { skin, contract, reduced, touch, levels };
  return {
    touch: touch.set,
    hear: levels.hear,
    render: (parts: PagePart[], font: string, icons: string, editor?: Editor) =>
      root.render(
        <Surface {...{ ...shared, font, icons, parts }}>
          {editor && (
            <ShellInput
              key={editor.id}
              page={extentOf(parts)}
              {...{ editor, font, reduced }}
            />
          )}
          {editor?.keys && (
            <KeyTarget
              key={editor.keys.name}
              typing={editor.keys}
              world={world}
            />
          )}
        </Surface>,
      ),
    close() {
      touch.close();
      return root.unmount();
    },
  };
}
