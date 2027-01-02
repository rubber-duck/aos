// What a flat page is made of. A control, a window, Chat or the Shell lays out
// one list of these, and `Surface` in cyber-glass.tsx draws them.
import type { FloorState } from "../../../packages/ipp/area.ts";
import type { Face } from "../../../packages/ipp/letters.ts";
import type { Finish, Result } from "./cyber-theme.ts";
import type { Vec2 } from "./types.ts";

/** An `ink`, which is linear channels, or a hex string. */
export type Color = string | readonly number[];
/**
 * A rectangle on a page, in its units. Windows say `width` and `height`, and the
 * Shell says `w` and `h`. A text has neither.
 */
export type Place = {
  x: number;
  y: number;
  width?: number;
  height?: number;
  w?: number;
  h?: number;
};
/** From where to where something reaches from top to bottom. */
export type Span = { y: number; height?: number; h?: number; size?: number };
/** Rows of RGBA from the top left. */
export type Pixels = {
  width: number;
  height: number;
  rgba: Uint8Array | Uint8ClampedArray;
};
/** Steps of work, as `Cells` shows them. */
export type Steps = {
  done?: number;
  total?: number;
  running?: boolean;
  failed?: boolean;
  /** An actor says so, and AOS has not seen it itself. */
  claimed?: boolean;
};

/** One rectangle, text, icon, meter or control of a page. */
export type Part = Place &
  Steps & {
    layer?: number;
    alpha?: number;
    color?: Color;
    /** It keeps its color while the beacon is on. */
    loud?: boolean;
    /** How a rectangle looks, or the icon in it. Without one it is a fill. */
    finish?: Finish | `${string}Icon` | "mark";
    radius?: number;
    image?: Pixels;

    /** A text, and how it is written. */
    label?: string;
    size?: number;
    face?: Face;
    bold?: boolean;
    italic?: boolean;

    /** What became of the last press on this control. */
    press?: Result;
    /** It is what moves of a wider control. */
    handle?: boolean;
    /** The share of its scale that a column of a chart shows. */
    value?: number;
    /** Whose voice a meter shows. */
    voice?: string;
    /** What the agent of a "mark" does, and whether the user has looked at it. */
    state?: FloorState | null;
    seen?: boolean;

    /** What it is about, if its light has to stay with that in a list. */
    key?: string | number;
    /** Parts of one group come and go together, see `Groups`. */
    group?: string;
    /** What asked for its group, which opens from there. */
    from?: Span;
    /** It makes way for what opens on this page. */
    flow?: boolean;
    /** The fold whose arrow this is. */
    turns?: string;
  };
/** A part that has its entity. */
export type NamedPart = Omit<Part, "finish"> & {
  id: string;
  finish?: Exclude<Part["finish"], "mark">;
};

/** What has the focus on a page. `of` tells which thing that is. */
export type FocusPart = Place & {
  finish: "focus";
  of?: string | number;
  layer?: number;
};
/** A light that runs once over the page, see web/lead.mjs. */
export type LeadPart = Place & {
  finish: "lead";
  key: string;
  w: number;
  h: number;
  from: Vec2;
  to: Vec2;
  color: Color;
  layer?: number;
};
/** Whatever a page can list. */
export type PagePart = Part | FocusPart | LeadPart;
