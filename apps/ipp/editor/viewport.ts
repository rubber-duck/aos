import type { By, Folds } from "@aos/code-editor";
import { codeAdvance } from "@ipp/letters";
import type { Buffer } from "./buffer";
import type { Diff } from "./model";

/**
 * One place where a text shows, with as much around it as that place needs.
 * Several can show the same text, or a piece of it each.
 */
export interface Viewport {
  /** Names its controls, because several can be on the screen at once. */
  readonly id: string;
  readonly buffer: Buffer;
  /** The lines that show, from `folds.from` to `folds.to`. */
  readonly folds: Folds;
  /** The first line in view, and how far a slow wheel has gone past it. */
  top: number;
  slide: number;
  /** The caret and the selection are in this one. */
  readonly focus: boolean;
  /** The numbers of the lines. */
  readonly numbers: boolean;
  /**
   * Room for the scroll bar also while every line fits, so that the text does
   * not move when there are more. With `never` something else moves the lines.
   */
  readonly bar: boolean | "never";
  /** What else stays free on the right of the text. */
  readonly aside?: number;
  /** What marks its changed lines, if it is not the file that is open. */
  readonly changes?: Diff;
  /** What else is said behind the end of a line. */
  readonly notes?: readonly { line: number; by: By; text: string }[];
}

/** All of a text, scrolled as the screen last left it. */
export function whole(buffer: Buffer): Viewport {
  return {
    id: "text",
    buffer,
    get folds() {
      return buffer.folds;
    },
    get top() {
      return buffer.top;
    },
    set top(line) {
      buffer.top = line;
    },
    get slide() {
      return buffer.slide;
    },
    set slide(part) {
      buffer.slide = part;
    },
    focus: true,
    numbers: true,
    bar: true,
  };
}

/** The letters of code, which are as high as those around it at this size. */
export function codeLetters(large: boolean) {
  const font = large ? 14.8 : 10.6;
  return { font, letter: font * codeAdvance };
}

/** The sizes of a text in units of its page, also to fit a page around it. */
export function measure(
  { buffer, numbers }: Pick<Viewport, "buffer" | "numbers">,
  large: boolean,
) {
  const { font, letter } = codeLetters(large);
  const digits = Math.max(3, String(buffer.lines.count).length);
  // Between the numbers and the text: what folds, and what has changed.
  const aside = large ? 30 : 21;
  return {
    font,
    letter,
    row: large ? 25 : 16.5,
    aside,
    /** Where the letters begin. */
    gutter: (large ? 14 : 12) + (numbers ? digits * letter : 0) + aside,
    /** What stays free on the right, with and without a scroll bar. */
    margin: { bar: large ? 34 : 22, none: large ? 14 : 10 },
  };
}
