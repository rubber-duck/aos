// The messages of a Stage and a reader's copy of its tree. The Stage itself
// runs on the host, which decides what an update may do:
// docs/architecture/stage.md in the AOS repository.

type Common = {
  /** Your own name for it, unique on the Stage: letters, digits, . _ - and /. */
  id: string;
  label?: string;
  /** The group it belongs to. Null moves it to the top. */
  in?: string | null;
  /** The element before it. Null makes it the first. */
  after?: string | null;
  attention?: boolean | null;
  disabled?: boolean | null;
  emphasis?: "high" | "low" | null;
  size?: "small" | "medium" | "large" | null;
};
/**
 * What an agent says about the last press of a button or a choice. The ID
 * `stage` stands for the form that the screen sends. Changing or removing what
 * was pressed counts as `done`. If a turn ends without a word, nobody knows.
 */
export type StageResult = {
  /** `working` holds the control down after this turn as well. */
  press?: "working" | "done" | "failed" | null;
  /** With `failed`: why, in a few words. */
  reason?: string;
};
/** A connection from a node of a graph to another one, never to a group. */
export type Link = {
  id: string;
  label?: string;
  dotted?: boolean;
  arrow?: "forward" | "both" | "none";
  /** Something runs over it now, or it failed. */
  state?: "busy" | "error";
};
export type StageElement =
  | (Common & {
      type: "group";
      arrange?: "column" | "row" | "grid" | null;
      children?: StageElement[];
    })
  | (Common & {
      type: "item";
      /**
       * What it is, in your own word. In a graph many words have a figure that
       * stands on the block, such as "database", and "plain" has none.
       */
      kind?: string | null;
      status?: string | null;
      detail?: string | null;
      selected?: boolean | null;
      /** One row, for an item in a table. */
      cells?: string[] | null;
      /** For an item in a graph: the nodes it points to. */
      to?: (string | Link)[] | null;
      shape?: "box" | "round" | "diamond" | "cylinder" | "circle" | null;
      /** For an item in a graph: it works, waits for the user, failed or is done. */
      state?: "busy" | "attention" | "error" | "done" | null;
    })
  | (Common & { type: "text" | "image" })
  | (Common & { type: "button" } & StageResult)
  | (Common & { type: "link"; target: string })
  | (Common & {
      type: "choice";
      options: string[];
      multiple?: boolean | null;
      selected?: string | string[] | null;
    } & StageResult)
  | (Common & {
      type: "input";
      kind?: "text" | "number" | "date" | null;
      placeholder?: string | null;
      value?: string | number | null;
    })
  | (Common & {
      type: "progress";
      /** From 0 to 1, or nothing while it is unknown. */
      value?: number | null;
      /** Finished steps, instead of a value. Leave out an unknown total. */
      done?: number | null;
      total?: number | null;
      running?: boolean | null;
      failed?: boolean | null;
      status?: string | null;
    })
  | (Common & {
      type: "table";
      columns: string[];
      /** An actor that answers `table.read`. Or give the rows as children. */
      source?: { actor: string; query?: Record<string, unknown> } | null;
      select?: boolean | null;
      selected?: string | null;
      children?: StageElement[];
    })
  | (Common & {
      type: "graph";
      /** Mermaid. Its nodes become items with the ID `graph/node`. */
      graph?: string;
    });

/** The payload of `stage.open`, for the service that keeps the Stages. */
export type StageOpen = {
  title: string;
  elements: StageElement[];
  /** On the grid, or as a card that follows the user. */
  place?: "grid" | "shell";
  size?: "small" | "medium" | "large";
  /** Beside this element, by its number on the user's screen. */
  near?: number;
};
/** Some fields of an element. A new ID needs a type. Null clears a field. */
export type StagePatch = { id: string } & Record<string, unknown>;
/** The payload of `stage.update`. It applies as a whole or not at all. */
export type StageUpdate = {
  set?: StagePatch[];
  remove?: string[];
  /** Make these look exactly like this, with everything in them. */
  replace?: StageElement[];
  /** The base of the last reply you read. */
  base?: number;
  if?: {
    id: string;
    is?: Record<string, unknown>;
    since?: number;
    subtree?: boolean;
    exists?: boolean;
  }[];
};
export type StageEvent = {
  /** The address of the Stage. */
  stage: string;
  title: string;
  /** The Stage after it. Not a new base, as you may not know all of it. */
  revision: number;
  id: string;
  event: "press" | "choose" | "type" | "open" | "focus" | "closed";
  value?: unknown;
  /** With a button, everything it was pressed for. */
  values?: Record<string, unknown>;
  /** The same in words. */
  text: string;
  /** Names this press, if the user waits for a result. */
  press?: string;
  /** How to say what became of it. */
  result?: string;
};

/**
 * The last press of a control, as every screen gets it. It is `held` from the
 * moment of the press until an agent says how it went, and `unknown` if none
 * can say so any more.
 */
export type StagePress = {
  id: string;
  state: "held" | "done" | "failed" | "unknown";
  reason?: string;
  /** The option, while only this screen knows about it. */
  value?: unknown;
};
/** By element, with `stage` for the form that the screen sends. */
export type StagePresses = Readonly<Record<string, StagePress>>;

/**
 * What a screen gets as `refusal` with a Stage, while the last thing the user
 * did there did not count.
 */
export type StageRefusal = {
  id: string;
  event: "press" | "choose" | "type";
  /** What was on the screen. */
  observedRevision: number;
  /** What the Stage was by then. */
  revision: number;
  /** The element the user could not have seen like this, if that is why. */
  changed?: string | null;
  /** Why, in a sentence for the user. */
  text: string;
};

/** The Stage itself is an element too, and holds everything at the top. */
export const root = "stage";
type Fields = Record<string, unknown>;
/** An element as readers get it, with its place among its neighbours. */
export type Placed = Fields & { id: string; type: string; order: number };

/**
 * A reader's copy of a Stage. Give it each change in order: the elements that
 * changed, in full, and the IDs of those that went away.
 */
export class StageTree {
  private elements = new Map<string, Placed>();
  private sorted?: Map<string, Placed[]>;

  apply({
    whole = false,
    set = {},
    remove = [],
  }: {
    whole?: boolean;
    set?: Record<string, Fields>;
    remove?: string[];
  }) {
    if (whole) this.elements.clear();
    for (const id of remove) this.elements.delete(id);
    for (const [id, fields] of Object.entries(set))
      this.elements.set(id, { ...fields, id } as Placed);
    this.sorted = undefined;
  }
  get(id: string) {
    return this.elements.get(id);
  }
  get stage(): Fields {
    return this.elements.get(root) ?? {};
  }
  get size() {
    return this.elements.size;
  }
  all() {
    return [...this.elements.values()].filter((e) => e.id !== root);
  }
  children(id = root): readonly Placed[] {
    if (!this.sorted) {
      this.sorted = new Map();
      for (const element of this.all()) {
        const parent = String(element.in ?? root);
        const list = this.sorted.get(parent);
        if (list) list.push(element);
        else this.sorted.set(parent, [element]);
      }
      // The host orders neighbours with the same number by ID, by code point.
      for (const list of this.sorted.values())
        list.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
    }
    return this.sorted.get(id) ?? [];
  }
  /** The groups around an element, from the closest to the Stage itself. */
  *above(id: string) {
    for (let e = this.elements.get(id); e && e.id !== root; ) {
      const parent = String(e.in ?? root);
      yield parent;
      e = this.elements.get(parent);
    }
  }
}
