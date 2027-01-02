// The agent that hears the user, as the cube in the World shows it. That is the
// one that the message line names, or the voice agent while nobody else has the
// conversation. This says what it does now, at which floor it is, and which
// light runs between the World and the Shell. grid/cube.tsx draws the cube, and
// world/world-manager.ts finds its place.
import type { Mood, Senses } from "../world/room";
import type { Area, Berth } from "../world/world-manager";
import { broken, working } from "./agent-status.ts";
import { roles } from "./language.mjs";
import { leadPart, leadWay } from "./lead.mjs";
import { boxProjection, groundBelow } from "./projection.mjs";

/** The way of a voice is at least and at most this long, in cells. */
const shortest = 3,
  longest = 12;
/** Half the width of the cube, and how high its middle and its flag are. */
const half = 2,
  middle = 3,
  flag = 5.3;
/** How long it shows that it is done, and that it got an answer, in ms. */
const doneLasts = 6000,
  answerLasts = 700;
/** The camera rests when nothing has moved for this long, in ms. */
const rest = 250;

type Vec2 = [number, number];
/** X, Y and Z of the middle, yaw, pitch and the height of the view. */
type Pose = [number, number, number, number, number, number];
type Size = { width: number; height: number };
type Box = Size & { x: number; y: number };
type Told = Senses["assistant"];
/** What the server knows of an agent. */
type Row = { status: string };
/** The voice of this tab, see voice-control.mjs. */
type Voice = {
  turn: "connecting" | "listening" | "thinking" | "speaking" | "muted" | null;
  /** The agent that it speaks for. */
  partner?: string | null;
  /** Whether the microphone is on. */
  hears: boolean;
};
/** What waits for the user, and where that is. */
type Ask = {
  id: string;
  agent?: string;
  /** The floor that asks, and who owns it. Without one it is on the cube. */
  floor?: string;
  owner?: string;
};
type Sent = Ask & {
  /** The button that it led to, and whether its light has run there. */
  end?: Vec2;
  led?: boolean;
  answered?: boolean;
};
type Floor = Area & { waits?: { column: number }[] };
/** One picture of the Shell. */
export type Scene = {
  viewport: Size;
  camera: Pose;
  /** The message line, and the agent that it names. */
  line?: Box;
  front?: string;
  areas: Floor[];
  /** The floor of the open chat, and where the assistant is. */
  chat?: Floor;
  berth?: Berth;
  lost: boolean;
  /** What the agent at the path `by` points at, in the World and in the Shell. */
  by?: string;
  pointing: {
    things: { area?: string }[];
    cards?: { id: string; rect: Box }[];
  };
  /** What waits for the user, and the button that shows it. */
  items: Ask[];
  button?: Box;
  /** How the user has answered, if so. */
  answerTo(id: string): unknown;
};

const round = (n: number) => Math.round(n * 1000) / 1000;

/**
 * All that it does, see `Mood` in world/room.ts. `turn` and `hears` are of the
 * voice, `row` is what the server knows of the agent, and `work` its steps.
 */
export function moodsOf({
  turn,
  hears,
  row,
  work,
  asks,
  outcome,
  lost,
}: {
  turn?: Voice["turn"];
  hears?: boolean;
  row?: Row;
  work?: Area["work"];
  asks?: boolean;
  outcome?: "done" | "failed";
  lost?: boolean;
}): Mood[] {
  if (lost) return ["asleep"];
  const moods = new Set<Mood>();
  if (turn === "connecting" || turn === "speaking") moods.add(turn);
  if (hears) moods.add("listening");
  if (turn === "thinking") moods.add("thinking");
  if (row && working(row)) {
    if (work?.done || work?.running) moods.add("working");
    if (!work?.running) moods.add("thinking");
  }
  if (asks) moods.add("waits");
  if (outcome) moods.add(outcome);
  return [...moods];
}

/** Where the cube will most likely be when it comes to this floor. */
export const berthBeside = (
  floor: Pick<Area, "address" | "x" | "z" | "width" | "depth" | "elevation">,
): Berth => ({
  x: floor.x + floor.width + half,
  z: floor.z + floor.depth - half,
  elevation: floor.elevation,
  of: floor.address,
});
/**
 * The pose that also has the cube in the picture, if it stands beside the
 * `floor` that the `pose` shows. What the user reads there only gets a little
 * smaller for it. On a narrow screen the cube stays at the edge.
 */
export function poseWith(
  pose: Pose,
  {
    berth,
    floor,
    pane,
    viewport,
    covers,
  }: {
    berth?: Berth;
    floor: Pick<Area, "address" | "x" | "z" | "elevation">;
    /** The panel on it, in cells of the floor. */
    pane: Box & { z: number };
    viewport: Size;
    /** What a panel of the Shell covers, in pixels from the left. */
    covers: number;
  },
): Pose {
  if (!berth || berth.of !== floor.address) return pose;
  const project = boxProjection(viewport.width, viewport.height, pose);
  const cube = project(
    [berth.x, berth.elevation + middle, berth.z],
    [2 * half, 2 * half, 2 * half],
  );
  const page = project(
    [
      floor.x + pane.x + pane.width / 2,
      floor.elevation + pane.y + pane.height / 2,
      floor.z + pane.z,
    ],
    [pane.width, pane.height, 0],
  );
  const margin = 16;
  const left = Math.min(cube.x, page.x) - margin;
  const right = Math.max(cube.x + cube.width, page.x + page.width) + margin;
  if (left >= covers && right <= viewport.width) return pose;
  const smaller = Math.max(1, (right - left) / (viewport.width - covers));
  if (smaller > 1.2) return pose;
  const [x, y, z, yaw, pitch, height] = pose;
  const aside =
    (((left + right) / 2 - (covers + viewport.width) / 2) * height) /
    viewport.height;
  // What is covered stays as wide, so it takes more of a larger view.
  const more = ((covers / 2) * height * (1 - smaller)) / viewport.height;
  const turn = (yaw * Math.PI) / 180;
  const by = aside + more;
  return [
    x + by * Math.cos(turn),
    y,
    z - by * Math.sin(turn),
    yaw,
    pitch,
    height * smaller,
  ];
}

type Timer = ReturnType<typeof setTimeout> | undefined;
/**
 * `tell` sends to the World, which answers where the cube is. `voice` can be
 * missing. `find` gives what the server knows of an agent by its path.
 */
export function startAssistant(
  tell: (value: Told) => Promise<{ berth?: Berth | null }> | undefined,
  {
    voice,
    find,
    repaint,
  }: {
    voice?: Voice;
    find(agent: string): Row | undefined;
    repaint(): void;
  },
) {
  let scene: Scene,
    told: Told = { moods: null },
    settling: Timer,
    // The user talks, also while the agent does.
    talks = false,
    // What became of its last turn, and of which agent.
    outcome: {
      agent?: string | null;
      busy?: boolean;
      mood?: "done" | "failed";
    } = {},
    resting: Timer,
    touch: Told["touch"],
    touching: Timer,
    // What waits for the user, with the light that led to the Shell.
    asked: Map<string, Sent> | undefined,
    lights: { part: ReturnType<typeof leadPart>; until: number }[] = [];

  /** The agent that it is, or null for the voice agent, or nothing. */
  function who() {
    const partner = voice?.turn ? voice.partner : scene.front;
    return partner ?? (voice?.turn ? null : undefined);
  }
  /** Whether the agent at this path is the one that the cube stands for. */
  const isIt = (path?: string, agent?: string | null) =>
    path !== undefined &&
    agent !== undefined &&
    (path === agent || (!!voice?.turn && path.startsWith("voice/")));

  function outcomeOf(agent: string | null, row?: Row) {
    const busy = !!row && working(row);
    if (outcome.agent !== agent) outcome = { agent, busy };
    else if (busy) outcome = { agent, busy };
    else if (outcome.busy) {
      // What was there before is no news. This has just ended.
      const mood =
        row && broken(row)
          ? "failed"
          : row?.status === "completed"
            ? "done"
            : undefined;
      outcome = { agent, mood };
      clearTimeout(resting);
      if (mood === "done")
        resting = setTimeout(() => {
          outcome = { agent };
          update();
        }, doneLasts);
    }
    return outcome.mood;
  }

  /** Where the user looks, as X and Z on the ground. */
  function looksAt() {
    const { viewport, camera } = scene;
    return groundBelow(viewport, camera, [camera[0], camera[2]], {
      ...{ left: 0, right: viewport.width },
      y: 0.55 * viewport.height,
    });
  }
  /** It only follows the user when it is out of sight. */
  function near(): Vec2 {
    const { viewport, camera } = scene;
    const [x, z] = looksAt();
    const now: Vec2 = [round(x), round(z)];
    const last = told.near;
    const wide = (camera[5] * viewport.width) / viewport.height;
    return last && Math.hypot(now[0] - last[0], now[1] - last[1]) < 0.4 * wide
      ? last
      : now;
  }
  /** Where the user's words start: at the message line, in front of the cube. */
  function mouth({ x, z }: Berth): Vec2 {
    const { viewport, camera, line } = scene;
    const [across, deep] = groundBelow(viewport, camera, [x, z + half], {
      y: line?.y ?? viewport.height,
      left: line ? line.x : 0,
      right: line ? line.x + line.width : viewport.width,
    });
    const reach = Math.max(shortest, Math.min(longest, deep - z - half));
    const aside = Math.max(-longest / 2, Math.min(longest / 2, across - x));
    return [round(x + aside), round(z + half + reach)];
  }

  function next(): Told {
    const { chat, pointing, by, berth, lost } = scene;
    const agent = who();
    if (agent === undefined) return { moods: null };
    const row = agent ? find(agent) : undefined;
    const its = agent ? chat : undefined;
    const mine: Scene["pointing"] = isIt(by, agent) ? pointing : { things: [] };
    // It goes to what it points at, and uses the Shell from where it is.
    const there = mine.things.find((thing) => thing.area);
    const floor = there?.area ?? its?.address;
    const work = agent === scene.front ? its?.work : undefined;
    const turn = voice?.turn;
    return {
      moods: moodsOf({
        turn,
        hears: voice?.hears && (turn !== "speaking" || talks),
        row,
        work,
        asks: [...(asked?.values() ?? [])].some((ask) =>
          isIt(ask.agent, agent),
        ),
        outcome: outcomeOf(agent, row),
        lost,
      }),
      ...(floor ? { floor } : { near: near() }),
      ...(berth && { from: mouth(berth) }),
      steps: work
        ? { done: work.done, running: work.running === true }
        : { done: 0 },
      touch: touch ?? (mine.cards?.length ? "reaches" : undefined),
    };
  }
  function say(value: Told) {
    if (JSON.stringify(value) === JSON.stringify(told)) return;
    told = value;
    void tell(value)?.then((answer) => {
      const same =
        JSON.stringify(answer?.berth) === JSON.stringify(scene.berth);
      // The next picture knows where it is.
      if (answer && !same) repaint();
    });
  }
  function update() {
    if (!scene) return;
    clearTimeout(settling);
    const value = next();
    const { from, near, ...rest_ } = value;
    const { from: was, near: wasNear, ...last } = told;
    if (was && from && JSON.stringify(rest_) === JSON.stringify(last))
      // Only the view has moved, and it may still do so.
      settling = setTimeout(() => say(next()), rest);
    else say(value);
  }

  /** Where the top of something in the World is on the screen. */
  function seen(at: [number, number, number]): Vec2 {
    const { viewport, camera } = scene;
    const { x, y } = boxProjection(
      viewport.width,
      viewport.height,
      camera,
    )(at, [0, 0, 0]);
    // Its light comes from the edge if it is not on the screen itself.
    return [
      Math.max(10, Math.min(viewport.width - 10, x)),
      Math.max(64, Math.min(viewport.height - 10, y)),
    ];
  }
  /** The flag of what waits, at the floor that asks or on the cube. */
  function flagOf({ agent, floor, owner }: Ask) {
    const { areas, berth } = scene;
    const area = areas.find((a) =>
      floor ? a.address === floor : a.owner === owner,
    );
    if (area) {
      const column = area.waits?.at(-1)?.column ?? Math.floor(area.width / 2);
      return seen([
        area.x + column + 0.5,
        area.elevation + 1,
        area.z + area.depth - 0.5,
      ]);
    }
    if (berth && isIt(agent, who())) return cubeFlag(berth, 1);
  }
  const cubeFlag = ({ x, z, elevation }: Berth, side: 1 | -1) =>
    seen([x + side * (half - 0.5), elevation + flag, z + half - 0.5]);
  const run = (key: string, from: Vec2, to: Vec2, role: keyof typeof roles) => {
    const part = leadPart(key, from, to, roles[role].light);
    const { seconds } = leadWay(part);
    lights.push({ part, until: performance.now() + 2000 * seconds + 900 });
    return 1000 * seconds;
  };
  /**
   * New requests run to the button of what waits. The answers run back to where
   * the request came from.
   */
  function lead({ items, button, answerTo }: Scene) {
    const first = !asked;
    const before = asked ?? new Map<string, Sent>();
    const now = new Map<string, Sent>();
    asked = now;
    const end: Vec2 | undefined = button && [
      button.x + 20,
      button.y + button.height / 2,
    ];
    for (const item of items) {
      const last = before.get(item.id);
      const ask: Sent = {
        ...item,
        end: end ?? last?.end,
        led: last?.led ?? first,
      };
      if (!ask.led && end) {
        const from = flagOf(item);
        // The cube may still be on its way from nowhere.
        if (from) {
          run(`ask ${item.id}`, from, end, "waits");
          ask.led = true;
        }
      }
      now.set(item.id, ask);
    }
    for (const [id, ask] of before) {
      if (now.has(id) || ask.answered) continue;
      const { end } = ask;
      const to = end && answerTo(id) ? flagOf(ask) : undefined;
      if (!end || !to) continue;
      const after = run(`answer ${id}`, end, to, "you");
      if (ask.floor || !isIt(ask.agent, who())) continue;
      // Its piece stands until the answer is there and pushes it down.
      now.set(id, { ...ask, answered: true });
      clearTimeout(touching);
      touching = setTimeout(() => {
        for (const [key, one] of asked ?? [])
          if (one.answered) asked?.delete(key);
        touch = "answered";
        update();
        touching = setTimeout(() => {
          touch = undefined;
          update();
        }, answerLasts);
      }, after);
    }
    for (const [id, ask] of before)
      if (ask.answered && !now.has(id) && touch === undefined) now.set(id, ask);
  }
  let calls: string | undefined;
  /** The user points at this request. A light shows where it came from. */
  function called(id?: string) {
    if (calls === id) return;
    calls = id;
    const ask = id === undefined ? undefined : asked?.get(id);
    const to = ask?.end && flagOf(ask);
    if (!ask?.end || !to) return;
    run(`call ${id} ${performance.now()}`, ask.end, to, "you");
    repaint();
  }
  let pointed = "";
  /** While it points at something in the Shell, its light leads there. */
  function point() {
    const { pointing, by, berth } = scene;
    const cards = isIt(by, who()) ? (pointing.cards ?? []) : [];
    const key = cards.map(({ id }) => id).join(" ");
    if (key && key !== pointed && berth)
      for (const { id, rect } of cards)
        run(
          `reach ${id} ${performance.now()}`,
          cubeFlag(berth, -1),
          [rect.x + rect.width / 2, rect.y],
          "agent",
        );
    if (!key || berth) pointed = key;
  }

  return {
    /**
     * The Shell has a new picture. `pointing` is what the agent at the path `by`
     * points at: `things` in the World and `cards` in the Shell. `items` wait for
     * the user, and `button` shows them.
     */
    update(now: Scene) {
      scene = now;
      lead(now);
      point();
      update();
      const time = performance.now();
      lights = lights.filter(({ until }) => until > time);
    },
    /** Someone else has the turn. */
    turned: update,
    /** One of them got louder, or is quiet with a level of 0. */
    heard({ who, level }: Senses["level"]) {
      if (who !== "you" || talks === level > 0) return;
      talks = level > 0;
      if (voice?.turn === "speaking") update();
    },
    called,
    /** The light between the World and the Shell, for the overlay. */
    get lights() {
      return lights.map(({ part }) => part);
    },
    get told() {
      return told;
    },
  };
}
