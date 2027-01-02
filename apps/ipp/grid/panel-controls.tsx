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
  type GuiControlHandle,
  type GuiControlRef,
  type GuiFocusChangeEvent,
  Layout,
  type LayoutProps,
  ScrollView,
  Skin,
  Style,
  TextInput,
} from "@ipp/react/gui";
import { Dropdown, type DropdownProps, useGuiKit } from "@ipp/react/gui-kit";
import {
  createContext,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Face } from "../../../packages/ipp/letters.ts";
import {
  type Control,
  groundOf,
  type Kit,
  type Result,
} from "./cyber-theme.ts";
import { valuesOf } from "./ground.tsx";
import { fontOf, widthOf } from "./letters.tsx";
import { Focused, numberOf } from "./panel-focus.tsx";
import {
  Box,
  type BoxProps,
  body,
  COLUMN,
  Count,
  Glyph,
  labelWidth,
  Line,
  Push,
  ROW,
  small,
  usePanel,
  Words,
} from "./panel-parts.tsx";

type View = { id: string; scroll: RefObject<GuiControlHandle | null> };
/** The nearest view that scrolls. */
const ViewContext = createContext<View | undefined>(undefined);

/**
 * What a control paints itself, over its theme. The panel draws one line around
 * whatever has the focus, so the control has none. With a `result` it shows
 * what became of its press, as `shows` in the theme says.
 */
function useOwnParts(result?: Result, finish?: Control) {
  const { contract } = useGuiKit();
  return useMemo(() => {
    const part = (name: string) => contract.guiPaintPartIndex({ part: name });
    const ground = result && groundOf({ finish, press: result });
    const rows = [
      { part: part("focusRing"), paint: false, color: [0, 0, 0, 0] },
      ...(ground
        ? [{ part: part("background"), paint_data: valuesOf(ground) }]
        : []),
    ];
    return contract.GuiSkin.encodeParts({
      nextSlot: rows.length,
      rows: new Map(rows.entries()),
    });
  }, [contract, result, finish]);
}
/** The line of the panel around the control `id`, while that has the focus. */
function useFocusLine(id: string, front?: number) {
  const { focus } = usePanel();
  const view = useContext(ViewContext)?.id;
  const [focused, setFocused] = useState(false);
  return {
    onFocusChange: (event: GuiFocusChangeEvent) => setFocused(event.focused),
    line: focused && <Focused {...{ id, view, front, focus }} />,
  };
}

type PressProps = LayoutProps & {
  look: "mainButton" | "secondary" | "menuRow";
  /** What it stands on, if it can show a `result`. */
  finish?: Control;
  /** What became of its last press. */
  result?: Result;
  label: string;
  press(): void;
  selected?: boolean;
  disabled?: boolean;
  focusable?: boolean;
  dim?: boolean;
  handle?: GuiControlRef;
  children: ReactNode;
};
/** Whatever can be pressed. The look has a row for each of its states. */
export function Press({
  look,
  finish,
  result,
  label,
  press,
  selected = false,
  disabled = false,
  focusable = true,
  dim,
  handle,
  children,
  ...layout
}: PressProps) {
  const id = useEntityId();
  const { font, busy } = usePanel();
  const kit: Kit = useGuiKit();
  const parts = useOwnParts(result, finish);
  const { line, onFocusChange } = useFocusLine(id, finish ? 4 : 0);
  return (
    <Entity id={id}>
      <PresentationGate open />
      <Bounds />
      <Style opacity={dim ? 0.5 : 1} />
      <Layout
        kind={ROW}
        align_items={0}
        fit_width={layout.width === undefined && !layout.flex}
        fit_height={layout.height === undefined}
        {...layout}
      />
      <Font source={fontOf(font)} font_size={body} />
      <Behavior
        enabled={!disabled && !busy}
        focusable={focusable}
        semantic_label={label}
      />
      <Skin theme={kit.theme(result ?? look)} parts={parts} />
      <Button
        ref={handle}
        skin={false}
        label=""
        selected={selected}
        onPress={press}
        onFocusChange={onFocusChange}
      />
      <Children>
        {children}
        {line}
      </Children>
    </Entity>
  );
}
// All of them are glass. The one that the page is about has a stronger rim, and
// its words say what the others do.
const looks = {
  primary: { look: "mainButton", finish: "primary" },
  other: { look: "secondary", finish: "key" },
} as const;
/** What a block does, and what it says about that. */
export type Act = {
  id: string;
  label: string;
  style?: "primary" | "danger";
  icon?: string;
  /** A letter of the label that does the same. */
  key?: string;
  press(): void;
  disabled?: boolean;
  outcome?: Result;
};
/**
 * A block with a label, and the letter of its key underlined. Its `outcome` is
 * what became of its last press.
 */
export function Action({
  action,
  height = 44,
  minWidth = 0,
  ...layout
}: LayoutProps &
  Pick<PressProps, "handle"> & { action: Act; minWidth?: number }) {
  const { label, style, icon, key, press, disabled, outcome } = action;
  const least = labelWidth(label) + (icon ? 60 : 32);
  const tone = disabled ? "neutral" : "text";
  return (
    <Press
      {...(style === "primary" ? looks.primary : looks.other)}
      {...{ label, disabled, height }}
      result={outcome}
      press={press}
      dim={disabled}
      {...(!layout.flex && { width: Math.max(minWidth, least) })}
      {...layout}
    >
      <Push />
      {icon && <Glyph name={icon} tone={tone} margin_right={8} />}
      <Line
        text={label}
        tone={tone}
        face="label"
        align_y={0}
        {...(key && { under: label.toLowerCase().indexOf(key) })}
      />
      <Push />
    </Press>
  );
}
/** One of a few views, and how many things are in it. */
export type TabItem = {
  id: string;
  name: string;
  count?: number;
  current: boolean;
  press(): void;
};
export function Tab({
  tab,
  size,
  height,
  pad = 0,
  badge,
  flex,
}: {
  tab: TabItem;
  size: number;
  height: number;
  pad?: number;
  /** What is in it waits for the user. */
  badge?: boolean;
  flex?: boolean;
}) {
  const { name, count, current, press } = tab;
  const counted = count !== undefined && (!badge || count > 0);
  // IPP wraps a text that is a hair wider than its room.
  const width =
    Math.ceil(widthOf(name, { size, face: "label" })) +
    1 +
    2 * pad +
    (counted ? 18 + widthOf(String(count), { size: small, face: "name" }) : 0);
  return (
    <Press
      look="menuRow"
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
        height={height}
        align_items={0}
        align_x={0}
        padding_left={pad}
        padding_right={pad}
      >
        <Line
          text={name}
          size={size}
          face="label"
          tone={current ? "text" : "neutral"}
          align_y={0}
        />
        {counted && <Count value={count} badge={badge} />}
      </Box>
    </Press>
  );
}

export type ScrollProps = LayoutProps & { children: ReactNode; label?: string };
export function Scroll({ children, label = "", ...layout }: ScrollProps) {
  const id = useEntityId();
  const kit: Kit = useGuiKit();
  const scroll = useRef<GuiControlHandle>(null);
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
function Reveal({
  target,
  view,
  opening,
}: {
  target: string;
  view: View;
  opening: boolean;
}) {
  const read = (entity: string, component: string, field: string) =>
    numberOf(useField(entity, component, field));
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
function useOpening(open: boolean) {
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

/** What the user types into one line. */
export type FieldBlock = {
  label: string;
  placeholder: string;
  value: string;
  /** How many letters it takes. */
  max: number;
  wrong?: boolean;
  change(value: string): void;
};
export function Field({ block, width }: { block: FieldBlock; width: number }) {
  const { label, placeholder, value, max, wrong, change } = block;
  const id = useEntityId();
  const ref = useRef<GuiControlHandle>(null);
  const { font, busy } = usePanel();
  const kit: Kit = useGuiKit();
  const parts = useOwnParts();
  const { line, onFocusChange } = useFocusLine(id);
  const [initial] = useState(value);
  return (
    <Box gap={4}>
      <Line text={label} face="name" tone={wrong ? "error" : "text"} />
      <Entity id={id}>
        <PresentationGate open />
        <Bounds />
        <Layout kind={0} width={width} height={40} clip />
        <Font source={fontOf(font)} font_size={body} />
        <Behavior enabled={!busy} semantic_label={label} />
        <Skin
          theme={
            value ? kit.controlTheme("textInput") : kit.theme("emptyInput")
          }
          parts={parts}
        />
        <TextInput
          ref={ref}
          skin={false}
          text={initial}
          placeholder={placeholder}
          onFocusChange={onFocusChange}
          onTextCommit={(typed) => {
            const kept = typed.value.slice(0, max);
            if (kept !== typed.value)
              void ref.current?.compareAndSet("text", typed.value, kept);
            change(kept);
          }}
        />
        <Children>{line}</Children>
      </Entity>
    </Box>
  );
}
/** A list to choose one from. */
export type SelectBlock = Pick<DropdownProps, "options" | "placeholder"> & {
  title?: string;
  label: string;
  value?: string;
  change(key: string): void;
};
export function Select({
  block,
  width,
}: {
  block: SelectBlock;
  width: number;
}) {
  const { title, label, options, value, placeholder, change } = block;
  const { busy } = usePanel();
  return (
    <Box gap={4}>
      {title && <Line text={title} face="name" />}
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
export type CheckBlock = {
  label: string;
  note?: string;
  checked: boolean;
  disabled?: boolean;
  change(on: boolean): void;
};
/** A checkbox whose words can be pressed too. */
export function Check({
  check,
  width,
  face,
}: {
  check: CheckBlock;
  width: number;
  face?: Face;
}) {
  const { label, note, checked, disabled = false, change } = check;
  const id = useEntityId();
  const { busy, font } = usePanel();
  const kit = useGuiKit();
  const parts = useOwnParts();
  const { line, onFocusChange } = useFocusLine(id);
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
        <Bounds />
        <Layout kind={0} width={20} height={20} margin_top={2} />
        <Font source={fontOf(font)} font_size={body} />
        <Behavior enabled={!disabled && !busy} semantic_label={label} />
        <Skin theme={kit.controlTheme("checkbox")} parts={parts} />
        <Checkbox
          skin={false}
          label=""
          checked={checked}
          onFocusChange={onFocusChange}
          onToggle={({ value, initial }) => {
            // IPP also reports what this page has set itself.
            if (!initial && value !== checked) change(value);
          }}
        />
        <Children>{line}</Children>
      </Entity>
      <Press
        look="menuRow"
        label={label}
        focusable={false}
        press={() => change(!checked)}
        disabled={disabled}
        kind={COLUMN}
        align_items={-1}
      >
        <Line text={label} face={face} />
        {note && <Words text={note} width={room} size={small} tone="neutral" />}
      </Press>
    </Box>
  );
}

/** A title and what it opens, which comes into view. */
export function Folding({
  open,
  children,
  ...box
}: Omit<BoxProps, "id" | "extra"> & { open: boolean }) {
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
