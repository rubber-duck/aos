// What the flat Shell shows for this window at its left edge. The Shell checks,
// draws and describes it, see apps/ipp/web/side-panel.mjs. These types are not
// part of the published `@ipp/shell` yet.

/**
 * Colors with a meaning: the user's own, an agent's, what waits for the user and
 * what failed.
 */
export type Tone =
  | "normal"
  | "strong"
  | "quiet"
  | "accent"
  | "agent"
  | "attention"
  | "error";
export type SideButton = {
  action: string;
  /** What it says. With an `icon` it shows that instead, and this explains it. */
  text: string;
  icon?: string;
  tip?: string;
  /** The one of several that is chosen. */
  on?: boolean;
  /** There is nothing to do right now. */
  off?: boolean;
  primary?: boolean;
  /** Whoever types in the text of the window goes on there after a press. */
  keeps?: boolean;
  /** How many there are, for a tab. */
  badge?: number;
  tone?: Tone;
};
/** One line of a side panel. All of them have the same height. */
export type SideRow = {
  /**
   * What the line stands for, for agents that read the screen. Lines without it
   * belong to the one before them, up to an empty line.
   */
  about?: {
    id: string;
    label?: string;
    kind?: string;
    state?: Record<string, string | number | boolean | undefined>;
  };
  icon?: string;
  text?: string;
  /** What the text is: the name of something, or a heading over what follows. */
  face?: "name" | "label";
  tone?: Tone;
  /** Less important words behind the text, and at the end of the line. */
  note?: string;
  end?: string;
  tip?: string;
  action?: string;
  /** Where the user is. */
  on?: boolean;
  keeps?: boolean;
  /** How far it is indented, in steps. */
  depth?: number;
  /** In a tree: whether what is below it shows, and the press that changes it. */
  open?: boolean;
  toggle?: string;
  buttons?: SideButton[];
  /** The same at the end of the line. */
  tools?: SideButton[];
};
/**
 * A panel at the left edge of the flat Shell, for what leads through the window
 * in front. The application says what is in it, and the Shell draws it. Which
 * lines are in view is up to the application: `app.layout` says as `side` how
 * many `rows` fit and how long a line is as `space`, in sizes of its letters. If it is
 * `docked`, the World is framed beside it. Presses arrive as `app.overlay`, the
 * wheel as `app.scroll` with the `id` of a block, and the pointer as `app.touch`.
 */
export type SidePanel = {
  layout: "side";
  anchor: "top-left";
  /** The button that opens and closes it, beside the one of the agents. */
  title: string;
  icon: string;
  toggle: string;
  open: boolean;
  /** How many things in it wait for the user. */
  waits?: number;
  tabs?: SideButton[];
  /** From the top down, or from the bottom up for those at the `end`. */
  blocks: {
    id: string;
    rows: SideRow[];
    /** The first line in view, of how many. */
    position?: number;
    total?: number;
    /** Leave room for the marks that fold and unfold. */
    tree?: boolean;
    end?: boolean;
  }[];
};
export type SideRoom = {
  rows: number;
  /** In sizes of the letters, for the functions of `@ipp/letters`. */
  space: number;
  docked: boolean;
  /** How much of the width it then takes from the World, in pixels. */
  covers: number;
};
