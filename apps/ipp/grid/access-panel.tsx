// Access control, drawn by IPP. `web/access-desk.mjs` says what is on the page
// and what each control does. This file only gives that a shape, with native
// controls for everything that can be pressed, typed or scrolled.

import { createRoot, useEntityId, useWorld } from "@ipp/react";
import { type GuiControlHandle, Group, SkinProvider } from "@ipp/react/gui";
import {
  type ComponentProps,
  type ComponentType,
  type ReactNode,
  useEffect,
  useRef,
} from "react";
import { cyberGlassSkin } from "./cyber-glass.tsx";
import { cut, fontOf, widthOf, wrap } from "./letters.tsx";
import {
  type Act,
  Action,
  Check,
  type CheckBlock,
  Field,
  type FieldBlock,
  Folding,
  Press,
  Scroll,
  type ScrollProps,
  Select,
  type SelectBlock,
  Tab,
  type TabItem,
} from "./panel-controls.tsx";
import { useLook } from "./look.ts";
import { createFocus, PanelFocus } from "./panel-focus.tsx";
import {
  Box,
  body,
  caps,
  COLUMN,
  Count,
  Enter,
  Glyph,
  labelWidth,
  Line,
  Mark,
  Motions,
  PanelContext,
  Push,
  Region,
  ROW,
  Rule,
  STACK,
  small,
  smallCaps,
  type Stated,
  type Status,
  states,
  Tag,
  tagWidth,
  usePanel,
  Words,
} from "./panel-parts.tsx";
import type { Contract, Host, World } from "./types.ts";

// What web/access-desk.mjs describes.
type Heading =
  | { text: string; question?: undefined }
  // It asks the user, and `question` tells this one from all others.
  | { text: string; question: string };
type Quote = { parts: { title: string; lines: string[] }[] };
type Value = string | { tag: string } | { code: string };
type EffectItem = {
  title: string;
  code: string;
  tag?: string;
  lines: string[];
};
type FoldBlock = {
  title: string;
  blocks: Block[];
  open: boolean;
  press(): void;
};
/** A role that an actor has, `on` a target. */
type GrantBlock = FoldBlock & { boxed: true; on: string; tag?: string };
type StateBlock = { text: string; tone: Status | "text" };
type RowBlock = { text: string; action?: Act };
type Block = { id?: string } & (
  | ({ kind: "heading" } & Heading)
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | ({ kind: "state" } & StateBlock)
  | ({ kind: "quote" } & Quote)
  | { kind: "section"; title: string; blocks: Block[] }
  | { kind: "facts"; rows: [name: string, ...values: Value[]][] }
  | { kind: "effects"; items: EffectItem[] }
  | ({ kind: "fold" } & ((FoldBlock & { boxed?: undefined }) | GrantBlock))
  | { kind: "reveal"; open: boolean; blocks: Block[] }
  | ({ kind: "row" } & RowBlock)
  | ({ kind: "field" } & FieldBlock)
  | ({ kind: "select" } & SelectBlock)
  | ({ kind: "check" } & CheckBlock)
);
type DeskItem = {
  id: string;
  title: string;
  lines: string[];
  mark?: string;
  outcome?: { text: string; tone: Status };
  current: boolean;
  press(): void;
};
type DeskList = {
  label: string;
  filters?: TabItem[];
  title?: { text: string; count: number };
  search?: FoldBlock;
  action?: Act & { icon: string; current: boolean };
  items: DeskItem[];
  foot?: Block[];
};
type DeskBar = { text?: string; option?: CheckBlock; actions: Act[] };
type DeskDetail =
  | { empty: { title: string; text: string } }
  | {
      empty?: undefined;
      id: string;
      /** The user fills it in. */
      form?: boolean;
      blocks: Block[];
      note?: { open: boolean; text: string };
      bar?: DeskBar;
    };
/** Whether this connection can decide anything. */
type DeskTop = {
  on: boolean;
  state: string;
  text: string;
  action: Act;
  details?: FoldBlock;
};
type DeskMessage = { text: string; error: boolean; n: number };
type DeskPage = {
  busy: boolean;
  scopes: (Required<TabItem> & { about: string })[];
  tabs: TabItem[];
  message?: DeskMessage;
  retry?: Act;
  top?: DeskTop;
  list?: DeskList;
  detail?: DeskDetail;
};

/** What has to be read letter by letter, like the code of a permission. */
const exact = { size: small - 1, face: "code" } as const;

function Heading({ block, width }: { block: Heading; width: number }) {
  const { compact } = usePanel();
  return (
    <Words
      text={block.text}
      size={compact ? 20 : 23}
      lead={1.32}
      width={width}
      face="name"
    />
  );
}
/** Once IPP has its text and the buttons that answer it, it tells which. */
function Question({
  block,
  width,
}: {
  block: Extract<Heading, { question: string }>;
  width: number;
}) {
  const id = useEntityId();
  const world = useWorld();
  const { stated, answers } = usePanel();
  useEffect(() => {
    const stop = world.subscribeCommits(tell);
    tell();
    return stop;
    function tell() {
      if (world.getCommitStatus().status !== "ready") return;
      let text: bigint;
      try {
        text = world.resolveEntity(id);
      } catch {
        // Not there yet: this was about an earlier change.
        return;
      }
      stop();
      stated?.({
        question: block.question,
        required: [text],
        choices: [...answers.values()],
      });
    }
  }, [block.question, id, world, stated, answers]);
  return (
    <Box id={id}>
      <Heading {...{ block, width }} />
    </Box>
  );
}

// The content of a page, block by block. `width` is what a block may take.
const blocks: {
  [Kind in Block["kind"]]: ComponentType<{
    block: Extract<Block, { kind: Kind }>;
    width: number;
  }>;
} = {
  heading: ({ block, width }) =>
    block.question ? (
      // A new one for every question, so that IPP can tell them apart.
      <Question key={block.question} {...{ block, width }} />
    ) : (
      <Heading {...{ block, width }} />
    ),
  text: ({ block, width }) => (
    <Words text={block.text} size={small} tone="neutral" width={width} />
  ),
  code: ({ block, width }) => (
    <Words text={block.text} {...exact} tone="neutral" width={width} />
  ),
  state: ({ block }) => <State {...block} />,
  quote: ({ block, width }) => (
    <Box kind={ROW} width={width} fit_height margin_top={18}>
      {/* The words of an agent. */}
      <Box fill="text" width={2} height={quoteHeight(block, width - 19)} />
      <Box
        flex={1}
        gap={12}
        fit_height
        padding_left={16}
        padding_top={2}
        padding_bottom={2}
      >
        {block.parts.map(({ title, lines }) => (
          <Box key={title} gap={4}>
            <Words
              text={title}
              size={small}
              tone="neutral"
              width={width - 19}
            />
            {lines.map((line, i) => (
              <Words key={i} text={line} width={width - 19} />
            ))}
          </Box>
        ))}
      </Box>
    </Box>
  ),
  section: ({ block, width }) => {
    const { compact } = usePanel();
    return (
      <Box gap={10} margin_top={compact ? 18 : 26}>
        {block.title && (
          <Words
            {...{ text: block.title, size: smallCaps, face: "label", width }}
            tone="neutral"
          />
        )}
        <Blocks blocks={block.blocks} width={width} />
      </Box>
    );
  },
  facts: ({ block, width }) => {
    const { compact } = usePanel();
    const names = block.rows.map(([name]) => widthOf(name, { size: body }));
    const side = Math.ceil(Math.max(...names));
    const room = compact ? width : width - side - 22;
    return (
      <Box gap={10}>
        {block.rows.map(([name, ...values]) => (
          <Box
            key={name}
            kind={compact ? COLUMN : ROW}
            gap={compact ? 0 : 22}
            align_items={-1}
          >
            <Line
              text={name}
              tone="neutral"
              size={compact ? small : body}
              {...(!compact && { fit_width: false, width: side })}
            />
            <Values values={values} width={room} />
          </Box>
        ))}
      </Box>
    );
  },
  effects: ({ block, width }) => (
    <Box gap={14}>
      {block.items.map((item) => (
        <Effect key={`${item.title}/${item.code}`} {...item} width={width} />
      ))}
    </Box>
  ),
  fold: ({ block, width }) =>
    block.boxed ? (
      <Grant fold={block} width={width} />
    ) : (
      <Box margin_top={22}>
        <Rule />
        <Fold fold={block} width={width} />
      </Box>
    ),
  reveal: ({ block, width }) => {
    // What closes keeps its content until nobody sees it.
    const last = useRef(block.blocks);
    if (block.open) last.current = block.blocks;
    return (
      <Region open={block.open}>
        <Box gap={14} padding_top={4}>
          <Blocks blocks={last.current} width={width} />
        </Box>
      </Region>
    );
  },
  row: ({ block, width }) => <Beside {...block} width={width} />,
  field: Field,
  select: Select,
  check: ({ block, width }) => (
    <Check check={block} width={width} face="name" />
  ),
};
function quoteHeight({ parts }: Quote, width: number) {
  const height = (text: string, size: number) =>
    wrap(text, { size }, width).length * size * 1.5;
  const each = parts.map(({ title, lines }) =>
    lines.reduce((sum, l) => sum + 4 + height(l, body), height(title, small)),
  );
  return each.reduce((sum, n) => sum + n, 4 + 12 * (parts.length - 1));
}
const Blocks = ({ blocks: list, width }: { blocks: Block[]; width: number }) =>
  list.map((block, i) => {
    // The one for this kind of block, which the compiler cannot follow.
    const Block = blocks[block.kind] as ComponentType<{
      block: Block;
      width: number;
    }>;
    return (
      <Block key={block.id ?? `${block.kind}-${i}`} {...{ block, width }} />
    );
  });
function State({ text, tone }: StateBlock) {
  const { mark, tone: words } =
    tone === "text" ? { mark: undefined, tone } : states[tone];
  return (
    <Box kind={ROW} gap={9} align_items={0}>
      <Mark state={mark} />
      <Line text={text} size={small} tone={words} align_y={0} />
    </Box>
  );
}
function Values({ values, width }: { values: Value[]; width: number }) {
  const shown: Omit<ComponentProps<typeof Words>, "width">[] = [];
  for (const value of values) {
    const last = shown.at(-1);
    if (typeof value === "string") shown.push({ text: value });
    else if ("code" in value)
      shown.push({ text: value.code, ...exact, tone: "neutral" });
    else if (last) last.after = value.tag;
  }
  return (
    <Box>
      {shown.map((value, i) => (
        <Words key={i} width={width} {...value} />
      ))}
    </Box>
  );
}
function Effect({
  title,
  code,
  tag,
  lines,
  width,
}: EffectItem & { width: number }) {
  const name = widthOf(title, { size: body, face: "name" }) + 12;
  // A long name leaves no room for its code beside it.
  const beside = name + widthOf(code, exact) <= width;
  return (
    <Box gap={2}>
      <Box kind={ROW} gap={12} align_items={0}>
        <Line text={title} face="name" />
        {beside && <Line text={code} {...exact} tone="neutral" />}
        {tag && <Tag text={tag} />}
      </Box>
      {!beside && <Words text={code} {...exact} tone="neutral" width={width} />}
      {lines.map((line, i) => (
        <Words key={i} text={line} size={small} tone="neutral" width={width} />
      ))}
    </Box>
  );
}
function Beside({ text, action, width }: RowBlock & { width: number }) {
  const { compact } = usePanel();
  const button = action ? labelWidth(action.label) + 32 : 0;
  const room = action && !compact ? width - button - 16 : width;
  return (
    <Box
      kind={compact ? COLUMN : ROW}
      gap={compact ? 10 : 16}
      align_items={compact ? -1 : 0}
      width={width}
      fit_height
    >
      <Box width={room} fit_height>
        <Words text={text} size={small} tone="neutral" width={room} />
      </Box>
      {action && (
        <Action action={action} height={40} margin_bottom={compact ? 4 : 0} />
      )}
    </Box>
  );
}
function Fold({
  fold,
  width,
  pad = 0,
}: {
  fold: FoldBlock;
  width: number;
  pad?: number;
}) {
  return (
    <Folding open={fold.open}>
      <Press
        look="menuRow"
        label={fold.title}
        press={fold.press}
        height={48}
        gap={10}
        padding_left={pad}
        width={width}
      >
        <Glyph name="expand" open={fold.open} />
        <Line
          text={fold.title}
          tone={fold.open ? "text" : "neutral"}
          align_y={0}
        />
      </Press>
      <Region open={fold.open}>
        <Box gap={14} padding_left={pad} padding_bottom={18}>
          <Blocks blocks={fold.blocks} width={width - 2 * pad} />
        </Box>
      </Region>
    </Folding>
  );
}
function Grant({ fold, width }: { fold: GrantBlock; width: number }) {
  const { compact } = usePanel();
  const inset = compact ? 14 : 40;
  // Another gap, for the space that pushes the tag to the end.
  const tail = fold.tag ? tagWidth(fold.tag) + 20 : 10;
  const title = widthOf(fold.title, { size: body, face: "name" });
  const room = width - 40 - title - 10 - tail - 14;
  const on = cut(fold.on, { size: small }, room);
  return (
    <Folding open={fold.open} fill="field" edge="line" width={width}>
      <Press
        look="menuRow"
        label={fold.title}
        press={fold.press}
        height={48}
        gap={10}
        padding_left={10}
        padding_right={14}
        width={width}
      >
        <Glyph name="expand" open={fold.open} />
        <Line text={fold.title} face="name" align_y={0} />
        <Line text={on} size={small} tone="neutral" align_y={0} />
        <Push />
        {fold.tag && <Tag text={fold.tag} />}
      </Press>
      <Region open={fold.open}>
        <Box gap={14} padding_left={inset} padding_bottom={18}>
          <Blocks blocks={fold.blocks} width={width - inset - 14} />
        </Box>
      </Region>
    </Folding>
  );
}

function Entry({
  item,
  width,
  pad,
}: {
  item: DeskItem;
  width: number;
  pad: number;
}) {
  const { title, lines, mark, outcome, current, press } = item;
  const outer = width - 33;
  const side = Math.max(
    mark ? widthOf(mark, { size: small }) + 8 : 0,
    outcome ? widthOf(outcome.text, { size: small }) + 8 : 0,
  );
  const under = lines.flatMap((line) =>
    wrap(line, { size: small }, outcome ? outer - side : outer),
  );
  const names = wrap(title, { size: body, face: "name" }, outer - side).length;
  const height = 2 * pad + names * body * 1.5 + 1 + under.length * small * 1.5;
  return (
    <Press
      look="menuRow"
      label={title}
      press={press}
      selected={current}
      align_items={2}
      fit_width={false}
    >
      <Box
        flex={1}
        height={height}
        padding_top={pad}
        padding_bottom={pad}
        padding_left={18}
        padding_right={15}
      >
        <Box kind={ROW} align_items={0} fit_width={false}>
          <Box flex={1} fit_height>
            <Words text={title} width={outer - side} face="name" />
          </Box>
          {mark && <Line text={mark} size={small} tone="neutral" />}
        </Box>
        {under.map((line, i) => (
          <Box key={i} kind={ROW} margin_top={i ? 0 : 1} fit_width={false}>
            <Box flex={1} fit_height>
              <Line text={line} size={small} tone="neutral" />
            </Box>
            {outcome && i === 0 && (
              <Line
                text={outcome.text}
                size={small}
                tone={states[outcome.tone]?.tone ?? "neutral"}
              />
            )}
          </Box>
        ))}
      </Box>
    </Press>
  );
}
/** One that `flows` is as high as its content, and scrolls with the page. */
const Area = ({
  flows,
  children,
  ...scroll
}: ScrollProps & { flows?: boolean }) =>
  flows ? children : <Scroll {...scroll}>{children}</Scroll>;

function List({
  list,
  width,
  height,
  flows,
}: {
  list: DeskList;
  width: number;
  height?: number;
  flows?: boolean;
}) {
  const { compact } = usePanel();
  const { filters, title, search, action, items, foot } = list;
  // Leaves room for the scroll bar.
  const inner = width - 8;
  return (
    <Box
      fill="list"
      width={width}
      {...(height ? { height } : { fit_height: !!flows })}
    >
      {filters && (
        <>
          <Box
            kind={ROW}
            width={width}
            height={44}
            extra={<Group axis={0} selection={0} />}
          >
            {filters.map((filter) => (
              <Tab
                key={filter.id}
                tab={filter}
                size={smallCaps}
                height={44}
                flex
              />
            ))}
          </Box>
          <Rule />
        </>
      )}
      {title && (
        <Box
          kind={ROW}
          gap={10}
          align_items={0}
          padding_left={18}
          padding_top={12}
          padding_bottom={8}
        >
          <Line text={title.text} face="label" />
          <Count value={title.count} />
        </Box>
      )}
      {search && (
        <>
          <Fold fold={search} width={width} pad={14} />
          <Rule />
        </>
      )}
      {action && (
        <>
          <Press
            look="menuRow"
            label={action.label}
            press={action.press}
            selected={action.current}
            height={compact ? 44 : 52}
            gap={10}
            padding_left={18}
            fit_width={false}
          >
            <Glyph name={action.icon} />
            <Line text={action.label} face="label" align_y={0} />
          </Press>
          <Rule />
        </>
      )}
      <Area flows={flows} flex={1} label={list.label}>
        <Box fit_width={false} extra={<Group axis={1} selection={0} />}>
          {items.map((item) => (
            <Entry
              key={item.id}
              item={item}
              width={inner}
              pad={compact ? 7 : 11}
            />
          ))}
          {foot && foot.length > 0 && (
            <Box gap={8} padding_left={18} padding_top={10} padding_bottom={10}>
              <Blocks blocks={foot} width={inner - 36} />
            </Box>
          )}
        </Box>
      </Area>
    </Box>
  );
}

function Bar({ bar, width }: { bar: DeskBar; width: number }) {
  const { compact, answers } = usePanel();
  const handle = (id: string) => (control: GuiControlHandle | null) => {
    if (control) answers.set(id, control.target.entity);
    else answers.delete(id);
  };
  const { text, option, actions } = bar;
  const pad = compact ? 16 : 32;
  const inner = width - 2 * pad;
  const least = (action: Act) =>
    Math.max(132, labelWidth(action.label) + (action.icon ? 60 : 32));
  const taken = actions.reduce((sum, a) => sum + least(a) + 14, 10);
  const stacked = compact || inner < taken + (text || option ? 200 : 0);
  const room = stacked ? inner : inner - taken;
  const three = stacked && actions.length === 3;
  const lone = three ? actions.find((a) => a.id === "unshared") : undefined;
  const row = actions.filter((action) => action !== lone);
  return (
    <Box fill="bar" width={width} fit_height>
      <Rule />
      <Box
        kind={stacked ? COLUMN : ROW}
        gap={stacked ? 12 : 24}
        align_items={stacked ? 2 : 0}
        padding_left={pad}
        padding_right={pad}
        padding_top={compact ? 10 : 14}
        padding_bottom={compact ? 14 : 18}
        width={width}
        fit_height
      >
        {text && (
          <Box width={room} fit_height>
            <Words text={text} size={small} tone="neutral" width={room} />
          </Box>
        )}
        {option && (
          <Box width={room} fit_height>
            <Check
              check={compact ? { ...option, note: undefined } : option}
              width={room}
            />
          </Box>
        )}
        {!stacked && !text && !option && <Push />}
        {lone && (
          <Action action={lone} handle={handle(lone.id)} width={inner} />
        )}
        <Box
          kind={ROW}
          gap={14}
          {...(stacked && { width: inner, fit_height: true })}
        >
          {row.map((action) => (
            <Action
              key={action.id}
              action={action}
              handle={handle(action.id)}
              minWidth={132}
              {...(stacked && {
                flex: three && action.id === "approve" ? 2 : 1,
              })}
            />
          ))}
        </Box>
      </Box>
    </Box>
  );
}
function Detail({
  detail,
  width,
  flows,
}: {
  detail: DeskDetail;
  width: number;
  flows?: boolean;
}) {
  const { compact } = usePanel();
  const pad = compact ? 16 : 32;
  const top = compact ? 18 : 28;
  const inner = Math.min(700, width) - 2 * pad;
  if (detail.empty) {
    const { title, text } = detail.empty;
    return (
      <Enter
        clip="appear"
        key="empty"
        width={width}
        {...(flows ? { height: 200 } : { flex: 1 })}
      >
        <Push down />
        <Box gap={8} align_x={0} align_items={0}>
          <Line text={title} size={compact ? 20 : 23} lead={1.35} face="name" />
          <Box align_items={0} align_x={0}>
            {wrap(text, { size: small }, Math.min(inner, 560)).map(
              (line, i) => (
                <Line key={i} text={line} size={small} tone="neutral" />
              ),
            )}
          </Box>
        </Box>
        <Push down />
      </Enter>
    );
  }
  return (
    <Box width={width} {...(flows ? { fit_height: true } : { flex: 1 })}>
      <Area flows={flows} key={detail.id} flex={1}>
        <Enter
          clip="appear"
          padding_left={pad}
          padding_right={pad}
          padding_top={top}
          padding_bottom={top}
          gap={detail.form ? 14 : 0}
        >
          <Blocks blocks={detail.blocks} width={inner} />
        </Enter>
      </Area>
      {detail.note && (
        <Region open={detail.note.open}>
          <Box
            kind={ROW}
            fill="field"
            width={width}
            fit_height
            gap={10}
            padding_left={pad}
            padding_right={pad}
            padding_top={12}
            padding_bottom={12}
          >
            <Glyph name="warning" size={18} align_y={-1} />
            <Words
              text={detail.note.text}
              size={small}
              width={width - 2 * pad - 28}
            />
          </Box>
        </Region>
      )}
      {detail.bar && <Bar bar={detail.bar} width={width} />}
    </Box>
  );
}
function Authority({ top, width }: { top: DeskTop; width: number }) {
  const { compact } = usePanel();
  const pad = compact ? 16 : 24;
  const inner = width - 2 * pad;
  return (
    <Box width={width} fit_height>
      <Box
        padding_left={pad}
        padding_right={pad}
        padding_top={compact ? 12 : 16}
      >
        <Box
          kind={compact ? COLUMN : ROW}
          gap={compact ? 10 : 16}
          align_items={compact ? -1 : 0}
          width={inner}
          fit_height
        >
          <State text={top.state} tone={top.on ? "approved" : "text"} />
          {!compact && (
            <Line text={top.text} size={small} tone="neutral" align_y={0} />
          )}
          {!compact && <Push />}
          <Action action={top.action} height={40} />
        </Box>
        {top.details ? (
          <Fold fold={top.details} width={inner} />
        ) : (
          <Box height={18} />
        )}
      </Box>
      <Rule />
    </Box>
  );
}
function Notice({ message, width }: { message: DeskMessage; width: number }) {
  const { compact } = usePanel();
  const { text, error } = message;
  const room = Math.min(compact ? width * 0.9 : 640, width * 0.9) - 36;
  const tone = error ? "error" : "online";
  return (
    <Enter
      key={message.n}
      clip={error ? "appear" : "visit"}
      fill="panel"
      edge={tone}
      align_x={0}
      align_y={1}
      margin_bottom={compact ? 130 : 92}
      padding_left={18}
      padding_right={18}
      padding_top={9}
      padding_bottom={9}
      style={{ opacity: 1, layer: 40 }}
    >
      <Words text={text} width={room} tone={error ? "error" : "text"} />
    </Enter>
  );
}

type PageProps = {
  page: DeskPage;
  width: number;
  height: number;
  close(): void;
};
function Header({ page, close, width }: Omit<PageProps, "height">) {
  const { compact } = usePanel();
  const size = compact ? smallCaps : caps;
  return (
    <Box fill="header" width={width} fit_height>
      <Box
        kind={ROW}
        align_items={0}
        padding_left={compact ? 14 : 24}
        padding_right={compact ? 4 : 12}
        padding_top={compact ? 4 : 8}
        gap={compact ? 4 : 10}
        width={width}
        fit_height
      >
        {!compact && <Glyph name="shield" size={24} />}
        <Line text="Access control" size={size} face="label" align_y={0} />
        <Push />
        {page.scopes.length > 0 && (
          <Box
            kind={ROW}
            edge="line"
            padding_left={1}
            padding_right={1}
            padding_top={1}
            padding_bottom={1}
            align_y={0}
            extra={<Group axis={0} selection={0} />}
          >
            {page.scopes.map((scope) => (
              <Press
                key={scope.id}
                look="menuRow"
                label={scope.about}
                press={scope.press}
                selected={scope.current}
                height={32}
                gap={8}
                padding_left={compact ? 8 : 12}
                padding_right={compact ? 8 : 12}
              >
                <Line
                  text={scope.name}
                  size={smallCaps}
                  face="label"
                  tone={scope.current ? "text" : "neutral"}
                  align_y={0}
                />
                {scope.count > 0 && <Count value={scope.count} badge />}
              </Press>
            ))}
          </Box>
        )}
        <Press
          look="menuRow"
          label="Close access control"
          press={close}
          width={44}
          height={42}
          padding_left={12}
        >
          <Glyph name="close" />
        </Press>
      </Box>
      <Box
        kind={ROW}
        padding_left={compact ? 4 : 10}
        extra={<Group axis={0} selection={0} />}
      >
        {page.tabs.map((tab) => (
          <Tab
            key={tab.id}
            tab={tab}
            // All four of them fit on a phone.
            size={compact ? 11 : caps}
            height={44}
            pad={compact ? 8 : 14}
            badge
          />
        ))}
      </Box>
      <Rule />
    </Box>
  );
}

const headerHeight = (compact: boolean) => (compact ? 4 : 8) + 42 + 44 + 1;
function Page({ page, width, height, close }: PageProps) {
  const { compact, focus, reduced } = usePanel();
  const tab = page.tabs.find(({ current }) => current)?.id;
  const { list, detail, top, retry } = page;
  const room = height - headerHeight(compact);
  const authority = top && <Authority top={top} width={width} />;
  const body = detail && <Body {...{ list, detail, width, room }} />;
  return (
    <Box kind={STACK} fill="panel" width={width} height={height}>
      <Box width={width} height={height}>
        <Header page={page} close={close} width={width} />
        {compact && top ? (
          // Too much for a small screen at once, so all of it scrolls together.
          <Scroll key={tab} flex={1}>
            <Box width={width} fit_height>
              {authority}
              {list && <List list={list} width={width} flows />}
              <Rule />
              {detail && <Detail detail={detail} width={width} flows />}
            </Box>
          </Scroll>
        ) : (
          <Box key={tab} width={width} flex={1}>
            {authority}
            <Box key="body" width={width} flex={1}>
              {body}
            </Box>
          </Box>
        )}
        {retry && (
          <Box kind={ROW} padding_left={24} padding_bottom={24}>
            <Action action={retry} />
          </Box>
        )}
      </Box>
      {page.message && <Notice message={page.message} width={width} />}
      <Box edge="edge" width={width} height={height} />
      <PanelFocus {...{ focus, width, height, reduced }} layer={30} />
    </Box>
  );
}
function Body({
  list,
  detail,
  width,
  room,
}: {
  list?: DeskList;
  detail: DeskDetail;
  width: number;
  /** How high it is. */
  room: number;
}) {
  const { compact } = usePanel();
  if (!list) return <Detail detail={detail} width={width} />;
  if (!compact)
    return (
      <Box kind={ROW} width={width} flex={1}>
        <List list={list} width={290} />
        <Box fill="line" width={1} fit_height={false} />
        <Detail detail={detail} width={width - 291} />
      </Box>
    );
  return (
    <>
      <List list={list} width={width} height={Math.round(room * 0.3)} />
      <Rule />
      <Detail detail={detail} width={width} />
    </>
  );
}

export const compactBelow = 700;
/** The size of the panel on a screen of `width` and `height`. */
export function panelSize(width: number, height: number) {
  const compact = width <= 760;
  return {
    width: Math.round(Math.min(1040, width * 0.96)),
    height: Math.round(compact ? height * 0.94 : Math.min(720, height * 0.92)),
  };
}

/**
 * What is in it has the look that AOS has right now. It is a question to the
 * user above everything else, so the beacon leaves it as it is.
 */
function Dressed({
  contract,
  skin,
  font,
  reduced,
  children,
}: {
  contract: Contract;
  skin: ReturnType<typeof cyberGlassSkin>;
  font: string;
  reduced: boolean;
  children: ReactNode;
}) {
  const look = useLook();
  return (
    <SkinProvider
      contract={contract}
      skin={skin.of({ ...look, beacon: false })}
      font={fontOf(font)}
      reducedMotion={reduced}
      fontSize={body}
    >
      {children}
    </SkinProvider>
  );
}

/**
 * Draw the pages of a desk into `world`, a canvas of the size of the panel.
 * `render` draws the page that the desk describes now. `stated` hears which
 * entities say a question and answer it, as soon as IPP has them.
 */
export function createAccessPanel(
  host: Host,
  world: World,
  contract: Contract,
  {
    font,
    icons,
    reduced = false,
    close,
    stated,
  }: {
    font: string;
    icons: string;
    reduced?: boolean;
    close(): void;
    stated?(question: Stated): void;
  },
) {
  const answers = new Map<string, bigint>();
  const focus = createFocus();
  const skin = cyberGlassSkin(contract);
  const root = createRoot(world, {
    host,
    contract,
    onError: (error) => console.error(error.stack),
  });
  return {
    render: (
      page: DeskPage,
      { width, height }: { width: number; height: number },
    ) =>
      root.render(
        <Dressed {...{ contract, skin, font, reduced }}>
          <PanelContext
            value={{
              font,
              icons,
              reduced,
              busy: page.busy,
              compact: width < compactBelow,
              stated,
              answers,
              focus,
            }}
          >
            <Motions contract={contract} />
            <Page {...{ page, width, height, close }} />
          </PanelContext>
        </Dressed>,
      ),
    close: () => root.unmount(),
  };
}
