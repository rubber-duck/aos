import type { Context, ObjectValue } from "@aos";
import { graphElement } from "@aos/semantic-ipp";
import {
  type Placed,
  type StagePresses,
  type StageRefusal,
  StageTree,
} from "@aos/stage";
import {
  drawScrolled,
  graphOf,
  hintOf,
  nextInput,
  pressed,
  progressOf,
  type Rows,
  repeats,
  type Scroll,
  settles,
  stageContent,
  waitingAt,
} from "@aos/stage/draw";
import {
  type FloorAnswer,
  type FloorState,
  type FloorWork,
  openArea,
  type Placement,
} from "@ipp/area";
import { createGraphScene, spatialView } from "@ipp/graph";
import type { IppClient, IppHostClient } from "@ipp/sdk";
import { contribute, type Viewpoint, type Widget } from "@ipp/shell";
import { windowHeader } from "@ipp/window";

type Pane = {
  render(layout: object): Promise<{ planes: ObjectValue[] }>;
  touch(at: ObjectValue): void;
  clear(): Promise<void>;
  close(): Promise<void>;
};
declare const ippGrid: {
  ink: Record<string, number[]>;
  createWindow(
    host: IppHostClient,
    world: IppClient,
    sdk: object,
    font: string,
    reduced: boolean,
    icons: string,
    options: { width: number },
  ): Promise<Pane>;
};
export type Screen = {
  host: IppHostClient;
  contract: typeof import("@ipp/sdk");
  manager: string;
  reduced: boolean;
  compact: boolean;
  font: string;
  icons: string;
};

type Head = {
  revision: number;
  /** Where the user put it. */
  at?: [number, number] | null;
  /** Where there is a good place for a new one. */
  beside?: { x: number; z: number };
  /** The floor of its agent. */
  owner?: string;
  /** It was here before this screen. */
  restored?: boolean;
  waiting: boolean;
  fresh: Record<string, number>;
  heard: { id: string; on: string[] }[];
  refusal?: StageRefusal | null;
  /** What became of the last press of each control. */
  presses: StagePresses;
  /** The connection to the agent is lost, so nothing here is current. */
  lost: boolean;
};
type Floor = Awaited<ReturnType<typeof openArea<IppClient>>>;
type Table = Rows & { asked?: string };

const units = 60;
/** Where the panel stands on its floor: its first column, and what it faces. */
const stand = { left: 1, row: 2 };
const pageOfRows = 8;
// Cells: how wide the panel is, and the space for a graph.
const widths = { small: 6, medium: 8, large: 12 };
const tall = { small: 4, medium: 6.5, large: 8.5 };
const spaces: Record<string, [number, number, number]> = {
  small: [11, 8, 8],
  medium: [19, 11, 10],
  large: [24, 13, 14],
};
/** A floor has at most 32 cells, with one on each side of what is on it. */
const widest = 30;
type Size = keyof typeof widths;
const sizeOf = (value: unknown): Size =>
  Object.hasOwn(widths, String(value)) ? (value as Size) : "medium";
type Place = { id: string; at?: object; children?: Place[] };
// The Shell has every element itself. It only asks where the visible ones are.
const placesOf = (nodes: Place[] = []): Place[] =>
  nodes.map(({ id, at, children }) => ({
    id,
    ...(at && { at }),
    ...(children && { children: placesOf(children) }),
  }));
/** What the floor goes without until its content is gone. */
const sides = ["width", "depth"];
// The floor shows its title with the plain characters of its font.
const plain = (title: string) =>
  title
    .replace(/[^ -~]+/g, "")
    .trim()
    .slice(0, 10)
    .trim() || "Stage";

/**
 * One Stage: its floor with the graphs of the agent, and a panel if there is
 * anything to write on it. Nothing is drawn that the agent did not create.
 */
export class StageView {
  changed = true;
  private tree = new StageTree();
  private arriving: ObjectValue[] = [];
  private head?: Head;
  private area?: Floor;
  private pane?: { width: number; window: Pane };
  private scene?: Awaited<ReturnType<typeof createGraphScene>>;
  private scroll?: Scroll;
  private position = 0;
  private tables = new Map<string, Table>();
  /** How each graph was drawn last. What changes in it follows from that. */
  private graphs = new Map<
    string,
    {
      of: string;
      origin: [number, number, number];
      drawing: ReturnType<typeof graphElement>;
    }
  >();
  private typing?: string;
  /** The node the user looks at, in one of the graphs. */
  private focus?: { graph: string; node: string };
  private error?: string;
  private placed?: string;
  /** What the floor was told last. */
  private told: Partial<Placement> = {};
  /** The presses that were there when it began to wait. */
  private before: StagePresses = {};
  /** No space for graphs here, so the panel lists them. */
  private flat = false;
  /** The floor is on a screen that is higher than it is wide. */
  private narrow = false;
  /** How wide a graph can be, in cells. */
  private room = widest;
  private offered = "";
  /** What was drawn last. A press is about that. */
  private drawn = 0;

  constructor(
    readonly address: string,
    private host: IppHostClient,
  ) {}
  get floor() {
    return this.area?.address;
  }

  apply(news: ObjectValue) {
    this.arriving.push(news);
    if (news.more === true) return;
    // Elements, listeners, presses and live table versions form one revision.
    const heads = this.arriving.map((part) => part.stage as unknown as Head);
    for (const part of this.arriving) this.tree.apply(part as never);
    this.arriving = [];
    const waited = this.head?.waiting;
    const head = {
      ...(news.stage as unknown as Head),
      heard: heads.flatMap((part) => part.heard),
      fresh: Object.fromEntries(
        heads.flatMap((part) => Object.entries(part.fresh)),
      ),
      presses: Object.fromEntries(
        heads.flatMap((part) => Object.entries(part.presses ?? {})),
      ),
    };
    for (const [id, table] of this.tables) {
      if (!this.tree.get(id)?.source) this.tables.delete(id);
      else if (head.fresh[id] !== this.head?.fresh[id])
        this.tables.set(id, { offset: table.offset, rows: [] });
    }
    this.head = head;
    if (head.waiting && !waited) this.before = head.presses;
    this.changed = true;
    this.error = head.refusal?.text;
    for (const id of this.graphs.keys())
      if (this.tree.get(id)?.type !== "graph") this.graphs.delete(id);
    for (const id of this.tables.keys())
      if (!this.tree.get(id)) this.tables.delete(id);
    if (this.typing && this.tree.get(this.typing)?.type !== "input")
      this.typing = undefined;
  }
  say(text: string) {
    this.error = text;
    this.changed = true;
  }
  fill({ element, fresh, ...page }: Rows & { element: string; fresh: number }) {
    const table = this.tables.get(element);
    // Only the newest request decides what is shown.
    if (
      !table ||
      table.offset !== page.offset ||
      table.asked !== `${page.offset}/${fresh}`
    )
      return;
    Object.assign(table, { error: undefined, total: undefined }, page);
    table.more =
      page.total == null
        ? page.rows.length === pageOfRows
        : page.offset + page.rows.length < page.total;
    this.changed = true;
  }
  /** The pages of live tables that the panel shows and does not have. */
  wanted() {
    return [...this.tables].flatMap(([element, table]) => {
      const fresh = this.head?.fresh[element] ?? 0;
      const key = `${table.offset}/${fresh}`;
      if (table.asked === key || !this.tree.get(element)?.source) return [];
      table.asked = key;
      return [{ stage: this.address, element, offset: table.offset, fresh }];
    });
  }
  touch(at: ObjectValue) {
    this.pane?.window.touch(at);
    return this.scene?.touch(at);
  }
  move({ position, delta }: ObjectValue) {
    const from = typeof position === "number" ? position : this.position;
    this.position = Math.max(
      0,
      Math.min(this.scroll?.max ?? 0, from + (Number(delta) || 0)),
    );
    this.changed = true;
  }
  /** What the user does is about the revision that was on the screen. */
  press(action: string, revision = this.drawn) {
    if (action === "close") return { event: "close" };
    const volume = this.scene?.pick(action);
    if (volume) {
      const graph = this.tree
        .all()
        .find((e) => e.type === "graph" && this.graph(e.id)?.pressed(volume));
      const node = graph && this.graph(graph.id)?.pressed(volume);
      if (!graph || !node) return;
      const same = this.focus?.node === node && this.focus.graph === graph.id;
      this.focus = same ? undefined : { graph: graph.id, node };
      this.changed = true;
      const id = graphOf(this.tree, graph).elements.get(node) ?? "";
      if (this.hears(id, "open")) return { revision, id, event: "open" };
      if (this.hears(graph.id, "focus"))
        return { revision, id: graph.id, event: "focus" };
      return;
    }
    const did = pressed(this.tree, action);
    if (!did) return;
    if ("act" in did) {
      const presses = this.head?.presses ?? {};
      if (repeats(this.tree, presses, did.act)) return;
      // The control goes down with the hand. The Shell knows the rest.
      if (this.head && settles(this.tree, did.act)) {
        const { id, value } = did.act;
        const held = { id: "", state: "held" as const, value };
        this.head = { ...this.head, presses: { ...presses, [id]: held } };
        this.changed = true;
      }
      return { revision, ...did.act };
    }
    this.changed = true;
    if ("edit" in did) this.typing = did.edit;
    else {
      const table = this.tables.get(did.rows);
      const step = did.next ? pageOfRows : -pageOfRows;
      if (table) table.offset = Math.max(0, table.offset + step);
    }
  }
  private hears(id: string, event: string) {
    const covers = [id, ...this.tree.above(id)];
    return this.head?.heard.some(
      (h) => h.on.includes(event) && covers.includes(h.id),
    );
  }
  /** Text from the input line, for the field that asked for it. Without `act`
   * it is what the field had already. */
  type(key: string, value: string) {
    if (!this.typing || key !== this.key(this.typing)) return;
    const id = this.typing;
    const same = value === String(this.tree.get(id)?.value ?? "");
    this.typing = nextInput(this.tree, id);
    this.changed = true;
    const act = { revision: this.drawn, id, event: "type", value };
    return same ? {} : { act };
  }
  /** The user looks at something else, so nothing here has the focus. */
  leave() {
    if (!this.focus) return;
    this.focus = undefined;
    this.changed = true;
  }
  // Element IDs can have characters that a key of the Shell cannot.
  private key(id: string) {
    const inputs = this.tree.all().filter((e) => e.type === "input");
    return `input-${inputs.findIndex((e) => e.id === id)}`;
  }

  private graph(id: string, origin = this.graphs.get(id)?.origin ?? [0, 0, 0]) {
    const element = this.tree.get(id);
    if (!element) return;
    const { graph, attention, selected } = graphOf(this.tree, element);
    if (!graph.nodes.length) return;
    const names = graph.nodes.map((n) => n.id);
    const own = this.focus?.graph === id ? this.focus.node : undefined;
    const focus = own !== undefined && names.includes(own) ? own : undefined;
    const [long, height, short] = spaces[sizeOf(element.size)];
    // A phone is higher than it is wide, and so is the floor on it.
    const [width, depth] = this.narrow ? [short, long] : [long, short];
    const size: [number, number, number] = [
      Math.min(width, this.room),
      height,
      depth,
    ];
    const what = {
      id,
      label: String(element.label ?? id),
      graph,
      focus,
      // The agent's choice stands back while the user looks at something else.
      selected: focus ?? selected,
      attention,
      origin,
      size,
    };
    const of = JSON.stringify(what);
    const last = this.graphs.get(id);
    if (last?.of === of) return last.drawing;
    const drawing = graphElement(what, last?.drawing);
    this.graphs.set(id, { of, origin, drawing });
    return drawing;
  }
  /** How much of its space a graph fills, in whole cells. */
  private extent({ id }: Placed) {
    const view = this.graph(id)?.view;
    const { origin } = this.graphs.get(id) ?? {};
    if (!view || !origin) return;
    const low = view.corner.map(Math.floor);
    const size = view.size.map((n, i) =>
      Math.ceil(view.corner[i] + n * view.step - low[i]),
    ) as [number, number, number];
    return { corner: low.map((n, i) => n - origin[i]), size };
  }
  /**
   * Places the graphs in rows, beside the panel if there is one, as far as a
   * floor can reach. The floor is as large as what stands on it.
   */
  private spread(panel: number) {
    const placed = new Map<string, [number, number, number]>();
    const left = panel ? panel + 2 : 1;
    let [x, z, deep, high] = [left, 1, 0, 0];
    let width = panel ? panel + 2 : widths.small,
      depth = 3;
    for (const graph of this.flat ? [] : this.tree.all()) {
      const extent = graph.type === "graph" && this.extent(graph);
      if (!extent) continue;
      const { corner, size } = extent;
      const [w, h, d] = size;
      if (x > left && x + w + 1 > 32) {
        x = left;
        z += deep + 1;
        deep = 0;
      }
      if (x + w + 1 > 32 || z + d + 1 > 32) continue;
      placed.set(graph.id, [x - corner[0], -corner[1], z - corner[2]]);
      width = Math.max(width, x + w + 1);
      depth = Math.max(depth, z + d + 1);
      high = Math.max(high, h);
      deep = Math.max(deep, d);
      x += w + 1;
    }
    const { content } = stageContent(this.tree, {
      heard: this.head?.heard,
      rows: (table) => this.rowsOf(table.id),
      // One without nodes is neither drawn nor listed yet.
      flat: (id) => !placed.has(id) && !!this.tree.children(id).length,
      error: this.error,
      presses: this.head?.presses,
    });
    return { placed, width, depth, high, content, panel };
  }
  private plan(panel: number, screen: Screen) {
    // Beside a panel there is less space for a graph.
    const { error } = this;
    const written = stageContent(this.tree, { error }).content.length;
    this.room = widest - (written ? panel + 1 : 0);
    const alone = this.spread(0);
    if (!alone.content.length) return { ...alone, page: undefined };
    const plan = this.spread(panel);
    return { ...plan, page: this.lay(plan, screen) };
  }
  /** What the floor says about the Stage. */
  private status(page?: ReturnType<StageView["lay"]>) {
    const { waiting = false } = this.head ?? {};
    const runs = this.tree.all().filter((e) => e.type === "progress");
    const steps = runs.map(progressOf);
    const over = ({ value, done, total, running }: (typeof steps)[0]) =>
      total
        ? (done ?? 0) >= total
        : value === 1 || (done !== undefined && running === false);
    const state: FloorState | null = waiting
      ? "attention"
      : steps.some((s) => s.failed)
        ? "error"
        : steps.every(over)
          ? null
          : "busy";
    // The floor has one row for steps. It shows those that go on.
    const counted = steps.filter((s) => s.done !== undefined);
    const now = counted.find((s) => !over(s)) ?? counted.at(-1);
    const work: FloorWork | null = now
      ? {
          done: now.done ?? 0,
          ...(now.total && { total: now.total }),
          ...(now.running !== undefined && { running: now.running }),
        }
      : null;
    const waits = waiting
      ? [
          {
            id: this.address,
            row: stand.row,
            column: page
              ? stand.left +
                waitingAt(this.tree, page.drawing.elements, {
                  units,
                  width: page.surface.width / units,
                  presses: this.before,
                })
              : 0,
          },
        ]
      : [];
    return { state, work, waits };
  }
  /** Whether a press of the user ended the wait. */
  private answer(): FloorAnswer | undefined {
    if (!this.told.waits?.length || this.head?.waiting) return;
    const { presses = {} } = this.head ?? {};
    const answered = Object.keys(presses).some(
      (id) => presses[id].id !== this.before[id]?.id,
    );
    return answered ? { id: this.address } : undefined;
  }

  /** Nothing if there is no free place for it in the World. */
  async draw(ctx: Context, screen: Screen) {
    const { head, tree } = this;
    if (!head) return;
    this.changed = false;
    const { compact, font, reduced, contract } = screen;
    this.narrow = compact;
    const { stage } = tree;
    const size = sizeOf(stage.size);
    const most = compact ? widths.medium : widths[size];

    this.flat = false;
    let plan = this.plan(most, screen);
    let status = this.status(plan.page);
    const spec = () => ({
      width: plan.width,
      depth: plan.depth,
      elevation: 0.75,
      title: plain(this.title),
      ...status,
    });
    const at = head.at ? { x: head.at[0], z: head.at[1] } : head.beside;
    const smaller = async <T>(attempt: () => Promise<T>) => {
      try {
        return await attempt();
      } catch (error) {
        if (!/free|room/i.test(String(error)) || !plan.placed.size) throw error;
        // A list of the nodes still fits where the graph does not.
        this.flat = true;
        plan = this.plan(most, screen);
        status = this.status(plan.page);
        return await attempt();
      }
    };
    const place = JSON.stringify(head.at);
    let shrinks = false;
    try {
      if (!this.area)
        this.area = await smaller(() =>
          openArea<IppClient>(ctx, this.host, screen.manager, {
            ...spec(),
            ...at,
            allowFallback: true,
            connectTo: head.owner ?? null,
            restored: head.restored === true,
          }),
        );
      else {
        const area = this.area;
        const answer = this.answer();
        // Only what is new, since saying a state again is news to the floor.
        const change = () =>
          Object.fromEntries(
            Object.entries(spec()).filter(
              ([key, value]) =>
                !(shrinks && sides.includes(key)) &&
                JSON.stringify(this.told[key as "width"]) !==
                  JSON.stringify(value),
            ),
          );
        // The floor goes from below its content only once that is gone.
        const { width, depth } = area.allocation;
        shrinks =
          plan.width <= width &&
          plan.depth <= depth &&
          plan.width + plan.depth < width + depth;
        if (answer || Object.keys(change()).length)
          await smaller(() =>
            area.configure(ctx, {
              ...change(),
              ...(answer && { answer }),
              // If it does not fit where it is, it moves as little as it can.
              allowFallback: true,
            }),
          );
        // Another screen moved it. The place can be taken on this one.
        if (head.at && this.placed !== place)
          await area.configure(ctx, at ?? {}).catch(() => {});
      }
    } catch (error) {
      if (!String(error).includes("No free Area")) throw error;
      return;
    }
    this.placed = place;
    this.told = spec();
    const { area } = this;

    const { panel } = plan;
    if (this.pane && this.pane.width !== panel) await this.takeDown();
    const { planes, height } = plan.page
      ? await this.write(area, screen, panel, plan.page)
      : { planes: [], height: 0 };

    const views = [...plan.placed].flatMap(([id, origin]) => {
      const graph = this.graph(id, origin);
      return graph ? [{ ...graph.view, lost: head.lost }] : [];
    });
    if (views.length || this.scene) {
      this.scene ??= await createGraphScene(
        area.world,
        contract,
        screen.host,
        reduced,
      );
      await this.scene.render(font, views);
    }
    this.drawn = head.revision;
    if (shrinks) await area.configure(ctx, spec());
    const high = Math.max(height, plan.high, 1);
    const whole = {
      id: "all",
      label: "All",
      target: [plan.width / 2, high / 2, plan.depth / 2] as [
        number,
        number,
        number,
      ],
      // From here nothing in front covers a name.
      ...spatialView,
      width: plan.width + 1,
      height: high + plan.depth * 0.45 + 2,
    };
    await this.offer(ctx, whole, plan, height);
    return {
      stage: this.address,
      address: area.address,
      x: plan.placed.size ? 0 : 1,
      y: 0,
      z: plan.placed.size ? plan.depth / 2 : 2,
      width: plan.placed.size ? plan.width : panel || plan.width,
      height: high,
      ...(plan.placed.size && { view: whole }),
      seen: head.revision,
      touch: true,
      planes,
      volumes: this.scene?.volumes ?? [],
      focus: this.focus,
    };
  }
  /**
   * Takes everything off its floor after an error, as half a picture would say
   * something the agent did not. What the Shell can show of it is an empty floor
   * in its place. The next change draws it again.
   */
  async clear(ctx: Context, { font }: Screen) {
    const { area, scene } = this;
    this.scene = this.typing = undefined;
    this.offered = "";
    this.changed = false;
    this.graphs.clear();
    if (!area) return;
    const { allocation } = area;
    const { width, depth, address } = allocation;
    // Nobody can answer it here, and nothing on it goes on.
    const broken = { state: "error", work: null, waits: [] } as const;
    this.told = { ...this.told, ...broken, waits: [] };
    // What is broken can also refuse to close.
    await Promise.allSettled([
      scene?.render(font, []).finally(() => scene.close()),
      this.takeDown(),
      contribute(ctx, address, [], []),
      area.configure(ctx, { ...broken, waits: [] }),
    ]);
    return {
      stage: this.address,
      address,
      ...{ x: 0, y: 0, z: depth / 2, width, height: 1 },
      seen: this.drawn,
      planes: [],
      volumes: [],
    };
  }
  /** Takes the panel off a floor that stays. */
  private async takeDown() {
    const { pane } = this;
    this.pane = undefined;
    await pane?.window.clear().finally(() => pane.window.close());
  }
  private get title() {
    return String(this.tree.stage.title ?? "Stage");
  }
  /** Lays out the panel. It is as tall as what is on it. */
  private lay(
    { content, panel }: ReturnType<StageView["spread"]>,
    { compact }: Screen,
  ) {
    const { ink } = ippGrid;
    const width = panel * units;
    const limit = units * (compact ? 12 : tall[sizeOf(this.tree.stage.size)]);
    const surface = {
      parts: [] as ObjectValue[],
      controls: [] as ObjectValue[],
      ink,
      width,
      height: limit,
      compact,
    };
    const body = windowHeader(surface, {
      title: this.title,
      actions: [{ action: "close", label: "Close", icon: "closeIcon" }],
    });
    const pad = 16;
    const top = body.y + pad / 2;
    const drawing = drawScrolled(
      surface,
      { x: pad, y: top, width: width - 2 * pad, height: limit - top - pad },
      content,
      {
        id: "stage",
        position: this.position,
        // A few more lines are easier to read than to scroll to.
        most: limit * 1.5 - top - pad,
      },
    );
    this.scroll = drawing.scroll;
    this.position = drawing.scroll?.position ?? 0;
    // As tall as what is on it, in steps the cubes of the floor share.
    const height = Math.ceil(((top + drawing.height + pad) / units) * 4) / 4;
    surface.parts.unshift({
      x: 0,
      y: 0,
      width,
      height: height * units,
      layer: 0,
      color: ink.page,
      finish: "page",
    });
    return { surface, drawing, height };
  }
  /** Draws the panel. */
  private async write(
    area: Floor,
    { host, contract, font, reduced, icons }: Screen,
    panel: number,
    { surface, drawing, height }: ReturnType<StageView["lay"]>,
  ) {
    this.pane ??= {
      width: panel,
      window: await ippGrid.createWindow(
        host,
        area.world,
        contract,
        font,
        reduced,
        icons,
        { width: panel },
      ),
    };
    const { planes } = await this.pane.window.render({
      ...surface,
      elements: drawing.elements,
      height,
    });
    return {
      planes: planes.map((plane) => ({
        ...plane,
        elements: placesOf(plane.elements as never),
      })),
      height,
    };
  }
  private rowsOf(id: string): Rows {
    if (!this.tables.has(id)) this.tables.set(id, { offset: 0, rows: [] });
    return this.tables.get(id) as Table;
  }

  /** The input line of the Shell belongs to the field that is being filled. */
  private offer(
    ctx: Context,
    whole: Viewpoint,
    { placed, panel }: { placed: Map<string, unknown>; panel: number },
    height: number,
  ) {
    this.typing ??= this.offered ? undefined : nextInput(this.tree);
    const field = this.typing && this.tree.get(this.typing);
    const label = field && String(field.label ?? "");
    const now = field ? String(field.value ?? "") : "";
    const widgets: Widget[] = field
      ? [
          {
            anchor: "bottom-center",
            layout: "input",
            input: {
              key: this.key(field.id),
              placeholder: `${label} · ${hintOf(field)}`.slice(0, 128),
              maxLength: 8192,
              submit: "enter",
              label: "Enter",
              mode: "done",
              form: true,
              ...(now && now.length <= 8192 && { initial: now }),
            },
          },
        ]
      : [];
    const views: Viewpoint[] = [
      ...(panel
        ? [
            {
              id: "stage",
              label: "Front",
              target: [
                panel / 2 + 1,
                height / 2 + 0.25,
                2,
              ] as Viewpoint["target"],
              yaw: 0,
              pitch: 3,
              width: panel + 1,
              height: Math.max(3, height + 2.25),
            },
          ]
        : []),
      ...(placed.size || !panel ? [whole] : []),
    ];
    const next = JSON.stringify([widgets, views]);
    if (next === this.offered || !this.area) return;
    this.offered = next;
    return contribute(ctx, this.area.address, widgets, views);
  }
  async close(ctx: Context) {
    const content = () =>
      Promise.all([this.scene?.close(), this.pane?.window.close()]);
    const { area } = this;
    this.area = undefined;
    if (area) await area.close(ctx, content);
    else await content();
  }
}
