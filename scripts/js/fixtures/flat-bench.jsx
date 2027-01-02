// The flat parts of AOS on a canvas of their own, for `flat-bench.mjs`.
import { createRoot, Entity } from "@ipp/react";
import {
  Behavior,
  Button,
  Checkbox,
  Font,
  Layout,
  Skin,
  Slider,
  Style,
  TextInput,
} from "@ipp/react/gui";
import { useGuiKit } from "@ipp/react/gui-kit";
import {
  cyberGlassSkin,
  Surface,
} from "../../../apps/ipp/grid/cyber-glass.tsx";
import { fontOf } from "../../../apps/ipp/grid/letters.tsx";
import { setLook } from "../../../apps/ipp/grid/look.ts";
import { createLevels } from "../../../apps/ipp/grid/ground.tsx";
import { createTouch } from "../../../apps/ipp/grid/motion.tsx";

// Without a look a control has the one that the theme gives to its kind.
const kinds = {
  button: ({ label, selected = false }, skin) => (
    <Button {...skin} label={label ?? ""} selected={selected} />
  ),
  check: ({ checked }, skin) => (
    <Checkbox {...skin} label="" checked={!!checked} />
  ),
  slider: ({ value = 0.5 }, skin) => (
    <Slider {...skin} min={0} max={1} value={value} />
  ),
  input: ({ text = "" }, skin) => <TextInput {...skin} text={text} />,
};

/** A native control: its `kind`, its place and the `look` of the theme. */
function Native({ id, font, native }) {
  const kit = useGuiKit();
  const { kind, x, y, width, height, look, disabled, size = 15 } = native;
  return (
    <Entity id={id}>
      <Style x={x} y={y} layer={3} />
      <Layout kind={0} width={width} height={height} />
      <Behavior enabled={!disabled} semantic_label={id} />
      <Font source={fontOf(font)} font_size={size} />
      {look && <Skin theme={kit.theme(look)} />}
      {kinds[kind](native, look && { skin: false })}
    </Entity>
  );
}

export function createBench(host, world, contract, options) {
  const { font, icons, reduced, size } = options;
  const skin = cyberGlassSkin(contract);
  const root = createRoot(world, { host, contract });
  const touch = createTouch();
  const levels = createLevels();
  const ground = {
    x: 0,
    y: 0,
    width: size.width,
    height: size.height,
    finish: "page",
    layer: 0,
  };
  return {
    /** The plain or the neon look, see grid/look.js. */
    look: setLook,
    render: (parts, natives = []) =>
      root.render(
        <Surface
          {...{ skin, contract, font, icons, reduced, touch, levels }}
          parts={[ground, ...parts]}
        >
          {natives.map((native, i) => (
            <Native
              key={native.id ?? i}
              id={native.id ?? `native-${i}`}
              {...{ font, native }}
            />
          ))}
        </Surface>,
      ),
    /** How loud somebody is, for parts with a `voice`. */
    hear: levels.hear,
    touch: (at, pressed) =>
      touch.set(at && { action: "touched", ...at }, pressed),
  };
}
