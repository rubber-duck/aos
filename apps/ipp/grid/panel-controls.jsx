// Whatever a panel can press, type, choose, tick, scroll or open. All of them are
// native controls of IPP, so the keyboard and the focus work by themselves.

import {
  Children,
  Entity,
  PresentationGate,
  useEntityId,
  useField,
} from "@ipp/react";
import {
  Behavior,
  Bounds,
  Button,
  Checkbox,
  Font,
  Layout,
  ScrollView,
  Skin,
  Style,
  TextInput,
} from "@ipp/react/gui";
import { Dropdown, useGuiKit } from "@ipp/react/gui-kit";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Box,
  body,
  COLUMN,
  Count,
  Glyph,
  Line,
  Push,
  ROW,
  small,
  usePanel,
  Words,
  widthOf,
} from "./panel-parts.jsx";

/** Whatever can be pressed. The look has a row for each of its states. */
export function Press({
  look,
  label,
  press,
  selected = false,
  disabled = false,
  focusable = true,
  dim,
  handle,
  children,
  ...layout
}) {
  const id = useEntityId();
  const { font, busy } = usePanel();
  const kit = useGuiKit();
  return (
    <Entity id={id}>
      <PresentationGate open />
      <Style opacity={dim ? 0.5 : 1} />
      <Layout
        kind={ROW}
        align_items={0}
        fit_width={layout.width === undefined && !layout.flex}
        fit_height={layout.height === undefined}
        {...layout}
      />
      <Font source={font} font_size={body} />
      <Behavior
        enabled={!disabled && !busy}
        focusable={focusable}
        semantic_label={label}
      />
      <Skin theme={kit.theme(look)} />
      <Button
        ref={handle}
        skin={false}
        label=""
        selected={selected}
        onPress={press}
      />
      <Children>{children}</Children>
    </Entity>
  );
}
const looks = {
  primary: ["solid", "page"],
  danger: ["amber", "error"],
  undefined: ["secondary", "text"],
};
/** A block with a label, and the letter of its key underlined. */
export function Action({ action, height = 44, minWidth = 0, ...layout }) {
  const { label, style, icon, key, press, disabled } = action;
  const [look, tone] = looks[style];
  const least = Math.ceil(widthOf(label, body)) + (icon ? 60 : 32);
  const shown = disabled ? "neutral" : tone;
  return (
    <Press
      {...{ look, label, press, disabled, height }}
      dim={disabled}
      {...(!layout.flex && { width: Math.max(minWidth, least) })}
      {...layout}
    >
      <Push />
      {icon && <Glyph name={icon} tone={shown} margin_right={8} />}
      <Line
        text={label}
        tone={shown}
        bold={style === "primary"}
        align_y={0}
        {...(key && { under: label.toLowerCase().indexOf(key) })}
      />
      <Push />
    </Press>
  );
}
export function Tab({ tab, size, height, pad, badge, flex }) {
  const { name, count, current, press } = tab;
  const counted = badge ? count > 0 : count !== undefined;
  // IPP wraps a text that is a hair wider than its room.
  const width =
    Math.ceil(widthOf(name, size)) +
    1 +
    2 * pad +
    (counted ? 18 + widthOf(String(count), small) : 0);
  return (
    <Press
      look="flat"
      label={name}
      press={press}
      selected={current}
      kind={COLUMN}
      height={height}
      {...(flex ? { flex: 1 } : { width })}
    >
      <Box
        kind={ROW}
        gap={8}
        height={height - 2}
        align_items={0}
        align_x={0}
        padding_left={pad}
        padding_right={pad}
      >
        <Line
          text={name}
          size={size}
          tone={current ? "text" : "neutral"}
          align_y={0}
        />
        {counted && <Count value={count} badge={badge} />}
      </Box>
      <Box fill="accent" alpha={current ? 1 : 0} height={2} fit_width={false} />
    </Press>
  );
}

const ViewContext = createContext();
export function Scroll({ children, label = "", ...layout }) {
  const id = useEntityId();
  const kit = useGuiKit();
  const scroll = useRef();
  const [bar, setBar] = useState(false);
  const view = useMemo(() => ({ id, scroll }), [id]);
  return (
    <Entity id={id}>
      <PresentationGate open />
      <Bounds />
      <Layout kind={COLUMN} clip {...layout} />
      <Behavior focusable={false} semantic_label={label} />
      <Skin theme={kit.theme("gridBody")} />
      <ScrollView
        ref={scroll}
        axis={1}
        bar_thickness={bar ? 5 : 0}
        bar_inset={3}
        onRangeChange={({ capacity }) => setBar(capacity[1] > 0)}
      />
      <Children>
        <ViewContext value={view}>{children}</ViewContext>
      </Children>
    </Entity>
  );
}
/**
 * While `target` opens, scroll as far as it takes to see it. It watches all the
 * time, because asking IPP only then would miss the first part of the way.
 */
function Reveal({ target, view, opening }) {
  const read = (entity, component, field) =>
    useField(entity, component, field).value;
  const top = read(target, "CanvasBounds", "y"),
    height = read(target, "CanvasBounds", "height"),
    viewTop = read(view.id, "CanvasBounds", "y"),
    viewHeight = read(view.id, "CanvasBounds", "height"),
    scrolled = read(view.id, "GuiScrollView", "offset_y");
  useEffect(() => {
    if (!opening) return;
    const below = top + height - (viewTop + viewHeight);
    // Its own title stays in view.
    const more = Math.min(below, top - viewTop - 8);
    if (more > 1)
      void view.scroll.current
        ?.action({ kind: "scrollTo", offset: [0, scrolled + more] })
        .catch(() => {});
  }, [opening, top, height, viewTop, viewHeight, scrolled, view]);
  return null;
}
/** Tells for how long something that just opened is to be kept in view. */
function useOpening(open) {
  const [opening, setOpening] = useState(false);
  const before = useRef(open);
  useEffect(() => {
    if (before.current === open) return;
    before.current = open;
    setOpening(open);
    if (!open) return;
    const timer = setTimeout(setOpening, 900, false);
    return () => clearTimeout(timer);
  }, [open]);
  return opening;
}

export function Field({ block, width }) {
  const { label, placeholder, value, max, wrong, change } = block;
  const id = useEntityId();
  const ref = useRef();
  const { font, busy } = usePanel();
  const kit = useGuiKit();
  const [initial] = useState(value);
  return (
    <Box gap={4}>
      <Line text={label} tone={wrong ? "error" : "text"} />
      <Entity id={id}>
        <PresentationGate open />
        <Layout kind={0} width={width} height={40} clip />
        <Font source={font} font_size={body} />
        <Behavior enabled={!busy} semantic_label={label} />
        <Skin
          theme={
            value ? kit.controlTheme("textInput") : kit.theme("emptyInput")
          }
        />
        <TextInput
          ref={ref}
          skin={false}
          text={initial}
          placeholder={placeholder}
          onTextCommit={(typed) => {
            const kept = typed.value.slice(0, max);
            if (kept !== typed.value)
              void ref.current?.compareAndSet("text", typed.value, kept);
            change(kept);
          }}
        />
      </Entity>
    </Box>
  );
}
export function Select({ block, width }) {
  const { title, label, options, value, placeholder, change } = block;
  const { busy } = usePanel();
  return (
    <Box gap={4}>
      {title && <Line text={title} />}
      <Dropdown
        label={label}
        options={options}
        value={value}
        placeholder={placeholder}
        disabled={busy}
        onChange={change}
        maxRows={7}
        layer={1}
        layout={{ width, height: 40 }}
      />
    </Box>
  );
}
/** A checkbox whose words can be pressed too. */
export function Check({ check, width, bold }) {
  const { label, note, checked, disabled = false, change } = check;
  const id = useEntityId();
  const { busy, font } = usePanel();
  const kit = useGuiKit();
  const room = width - 32;
  return (
    <Box
      kind={ROW}
      gap={12}
      align_items={-1}
      style={{ opacity: disabled ? 0.5 : 1 }}
    >
      <Entity id={id}>
        <PresentationGate open />
        <Layout kind={0} width={20} height={20} margin_top={2} />
        <Font source={font} font_size={body} />
        <Behavior enabled={!disabled && !busy} semantic_label={label} />
        <Skin theme={kit.controlTheme("checkbox")} />
        <Checkbox
          skin={false}
          label=""
          checked={checked}
          onToggle={({ value, initial }) => {
            // IPP also reports what this page has set itself.
            if (!initial && value !== checked) change(value);
          }}
        />
      </Entity>
      <Press
        look="flat"
        label={label}
        focusable={false}
        press={() => change(!checked)}
        disabled={disabled}
        kind={COLUMN}
        align_items={-1}
      >
        <Line text={label} bold={bold} />
        {note && <Words text={note} width={room} size={small} tone="neutral" />}
      </Press>
    </Box>
  );
}

/** A title and what it opens, which comes into view. */
export function Folding({ open, children, ...box }) {
  const id = useEntityId();
  const view = useContext(ViewContext);
  const opening = useOpening(open);
  return (
    <Box id={id} {...box} extra={<Bounds />}>
      {children}
      {view && <Reveal {...{ target: id, view, opening }} />}
    </Box>
  );
}
