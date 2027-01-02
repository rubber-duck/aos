import type { ObjectValue } from "@aos";
import {
  element,
  type Region,
  type SemanticNode,
} from "@aos/semantic-vocabulary";
import { cut, type Face, widthOf } from "@ipp/letters";

export type Ink = Record<string, number[]>;
type Colour = number[] | string;

/** One of the panes. `elements` say what the drawing means, for agents. */
export class Page {
  readonly parts: ObjectValue[] = [];
  readonly controls: ObjectValue[] = [];
  readonly elements: SemanticNode[] = [];
  /** Letters, rows and bars. A page that a phone shows alone has larger ones. */
  readonly size: number;
  readonly small: number;
  /** The capitals of buttons, which look larger than they are. */
  readonly caps: number;
  readonly row: number;
  readonly bar: number;
  readonly edge: number;

  constructor(
    readonly ink: Ink,
    /** In cells. */
    readonly cells: number,
    readonly rows: number,
    readonly large: boolean,
    /** What is on it stands by itself, with nothing behind it. */
    readonly bare = false,
  ) {
    this.size = large ? 21 : 11.5;
    this.small = large ? 18 : 10;
    this.caps = large ? 16 : 9;
    this.row = large ? 42 : 19;
    this.bar = large ? 58 : 30;
    this.edge = large ? 16 : 10;
    if (!bare)
      this.box(0, 0, this.width, this.height, {
        color: ink.page,
        finish: "page",
      });
  }
  get width(): number {
    return this.cells * 60;
  }
  get height(): number {
    return this.rows * 60;
  }

  box(
    x: number,
    y: number,
    width: number,
    height: number,
    part: {
      color?: Colour;
      finish?: string;
      layer?: number;
      alpha?: number;
      key?: string;
    },
  ): void {
    if (width > 0 && height > 0)
      this.parts.push({ x, y, width, height, layer: 1, ...part });
  }
  /** Words. They are cut if they would go beyond `room`. */
  text(
    x: number,
    y: number,
    label: string,
    {
      size = this.size,
      face,
      color = this.ink.text,
      room,
      ...part
    }: {
      size?: number;
      face?: Face;
      color?: Colour;
      room?: number;
      layer?: number;
      key?: string;
    } = {},
  ): number {
    const letters = { size, ...(face && { face }) };
    const shown = room === undefined ? label : cut(label, letters, room);
    if (!shown.trim()) return 0;
    const words = { x, y, label: shown, ...letters, color, layer: 4 };
    this.parts.push({ ...words, ...part });
    return widthOf(shown, letters);
  }
  /** Words in the middle of a row that begins at `y`. */
  line(
    x: number,
    y: number,
    label: string,
    options: Parameters<Page["text"]>[3] & { height?: number } = {},
  ): number {
    const { height = this.row, ...rest } = options;
    const size = rest.size ?? this.size;
    return this.text(x, y + (height - size * 1.12) / 2, label, rest);
  }
  widthOf(label: string, size = this.size, face?: Face): number {
    return widthOf(label, { size, ...(face && { face }) });
  }

  /** Put all of another page on this one, in cells. `name` keeps its parts
   * apart from those of others. */
  put(name: string, page: Page, x: number, y: number): void {
    const moved = <T extends { x: number; y: number }>(one: T): T => ({
      ...one,
      ...{ x: one.x + x * 60, y: one.y + y * 60 },
    });
    const place = (node: SemanticNode): SemanticNode => ({
      ...node,
      ...(node.at && { at: moved(node.at) }),
      ...(node.children && { children: node.children.map(place) }),
    });
    for (const part of page.parts)
      this.parts.push({
        ...moved(part as Region),
        key: `${name}/${part.key ?? ""}`,
      });
    for (const control of page.controls)
      this.controls.push({ ...moved(control as Region) });
    this.elements.push(...page.elements.map(place));
  }
  press(action: string, at: Region, more: ObjectValue = {}): void {
    if (at.width > 0 && at.height > 0)
      this.controls.push({ action, ...at, ...more });
  }
  /** How wide a button with these words is. */
  keyWidth(label: string): number {
    return this.widthOf(label, this.caps, "label") + this.small * 1.5;
  }
  /** A button with words. It answers with its width. */
  button(
    action: string,
    label: string,
    x: number,
    y: number,
    {
      height = this.row,
      finish = "key",
      on = false,
      hidden = false,
      tip,
      keeps = false,
    }: {
      height?: number;
      finish?: string;
      on?: boolean;
      /** It is described by what it belongs to. */
      hidden?: boolean;
      tip?: string;
      /** A press leaves the keyboard where it is. */
      keeps?: boolean;
    } = {},
  ): number {
    const width = this.keyWidth(label);
    const h = height - 4;
    const at = { x, y: y + 2, width, height: h };
    this.press(action, at, { ...(tip && { tip }), ...(keeps && { keeps }) });
    this.box(x, y + 2, width, h, {
      finish: on ? "selected" : finish,
      layer: 2,
    });
    this.line(x + this.small * 0.75, y + 1, label, {
      ...{ size: this.caps, face: "label", height: h },
    });
    if (!hidden)
      this.elements.push(element("button", action, tip ?? label, { at }));
    return width;
  }
  icon(
    action: string,
    icon: string,
    label: string,
    x: number,
    y: number,
    {
      size = this.bar,
      off = false,
      keeps = false,
    }: {
      size?: number;
      off?: boolean;
      /** Whoever types in the text goes on there after a press. */
      keeps?: boolean;
    } = {},
  ): void {
    const glyph = Math.round(size * 0.46);
    const at = { x, y, width: size, height: size };
    this.box(x + (size - glyph) / 2, y + (size - glyph) / 2, glyph, glyph, {
      finish: icon,
      color: off ? this.ink.line : this.ink.text,
      layer: 3,
      key: action,
    });
    if (off) return;
    this.press(action, at, { tip: label, ...(keeps && { keeps }) });
    this.elements.push(element("button", action, label, { at }));
  }
  /** How wide a choice has to be for all of its words. */
  choiceWidth(options: { label: string }[]): number {
    return options.reduce((n, { label }) => n + this.keyWidth(label), 0);
  }
  /** Pick one of a few. The chosen one stays lit. */
  choice(
    id: string,
    label: string,
    options: { action: string; label: string; on: boolean }[],
    x: number,
    y: number,
    width: number,
    height = this.row,
  ): void {
    const { ink, caps: size } = this;
    this.box(x, y, width, height, { finish: "field" });
    const total = this.choiceWidth(options);
    let at = x;
    options.forEach((option, i) => {
      const w = (width * this.keyWidth(option.label)) / total;
      if (option.on)
        this.box(at, y, w, height, { finish: "current", layer: 2 });
      else if (i && !options[i - 1].on)
        this.box(at, y + height / 4, 0.8, height / 2, {
          color: ink.line,
          layer: 2,
        });
      this.line(
        at + (w - this.widthOf(option.label, size, "label")) / 2,
        y,
        option.label,
        {
          ...{ size, face: "label", height },
          color: option.on ? ink.text : ink.neutral,
        },
      );
      this.press(option.action, { x: at, y, width: w, height });
      at += w;
    });
    this.elements.push(
      element("choice", id, label, {
        at: { x, y, width, height },
        state: {
          selected: options.find((o) => o.on)?.label,
          options: options.map((o) => o.label).join(", "),
        },
      }),
    );
  }

  /** The ground of the bar on top, and the line below it. */
  header(): void {
    this.box(2, 2, this.width - 4, this.bar - 2, { finish: "header" });
    this.rule(this.bar);
  }
  rule(y: number): void {
    this.box(0, y, this.width, 0.8, { color: this.ink.line, layer: 2 });
  }

  bars(
    range: { id: string; position: number; max: number; step: number },
    top: number,
    track: number,
    fit: number,
    count: number,
  ): void {
    if (range.max <= 0) return;
    const wide = this.large ? 10 : 6;
    const thumb = Math.max(20, (track * fit) / count);
    const x = this.width - wide - 2;
    this.box(
      x,
      top + ((track - thumb) * range.position) / range.max,
      wide,
      thumb,
      {
        color: this.ink.neutral,
        alpha: 0.4,
        layer: 2,
        key: "thumb",
      },
    );
    this.press(
      `scrollbar:${range.id}`,
      { x: this.width - wide * 3, y: top, width: wide * 3, height: track },
      { scroll: { ...range, thumb } },
    );
  }
}

/** The beginning of a text, with at most so many letters. */
export function beginning(text: string, most: number): string {
  const all = Array.from(text);
  return all.length <= most ? text : `${all.slice(0, most - 1).join("")}…`;
}
