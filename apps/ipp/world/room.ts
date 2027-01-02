import type { IppClient, IppHostClient } from "@ipp/sdk";
import * as contract from "@ipp/sdk";
import {
  WorldManager,
  type Area,
  type Berth,
  type Times,
} from "./world-manager";

export type Settings = {
  view: string;
  pose?: number[];
  active?: string;
  bloom: boolean;
  /** Everything is dark wet glass, and light comes from tubes and holograms. */
  neon?: boolean;
  /** The rest of how the user has set the light, see web/light.mjs. */
  beacon?: boolean;
  room?: number;
  glow?: number;
  /** The connection to the server is lost, so nothing here is current. */
  lost: boolean;
  hand?: Hand;
  /** Where the assistant is, if there is one. */
  berth?: Berth;
};
/** The user's pointer on the tiles of a floor, in cells from its middle. */
export type Hand = {
  address: string;
  x: number;
  z: number;
  pressed: boolean;
};
type Target = {
  x: number;
  y: number;
  width: number;
  height: number;
  action: string;
  address: string;
};
type By = "you" | "agent";
/**
 * What a host has seen of the messages between two actors. The ends are
 * addresses of applications or Areas. A new one is an `ask`, which stays open
 * until it is settled, a `tell` that wants no answer, or a `stream`, which is a
 * transfer. `count` puts several that follow each other into one light. One that
 * is `resting` had begun before this screen could see it, so no light runs. If
 * an open one is told again, its ends have moved.
 *
 * Later news of the same `id` settles it: an `answer`, `failed`, or `lost` if
 * nobody can tell what became of it. `close` ends a transfer, and takes away a
 * question that this screen can not follow any longer.
 */
export type Signal =
  | {
      id: string;
      kind: "ask" | "tell" | "stream";
      from: string;
      to: string;
      by?: By;
      count?: number;
      resting?: boolean;
    }
  | { id: string; kind: "answer" | "failed" | "lost" | "close"; by?: By };
/** Where something is on the floor of an Area, from its corner, in cells. */
export type Place = {
  id: string;
  /** The address of the Area. */
  area: string;
  low: number[];
  high: number[];
  /** For something on a panel, the left edge of that panel and its width. */
  side?: number;
  width?: number;
};
/** What the assistant can be doing, all at once, see grid/cube-glass.ts. */
export type Mood =
  /** Nobody hears the user yet. */
  | "connecting"
  | "listening"
  | "thinking"
  | "speaking"
  | "working"
  | "waits"
  | "failed"
  | "done"
  | "asleep";
/**
 * What agents do with the screen and the voice. Each replaces what it said
 * before, except for `level`.
 */
export type Senses = {
  /**
   * What agents have read just now. Without a place it is the whole Area. A
   * higher `n` is another read, and of what is `held` they only know that it is
   * there.
   */
  reading: {
    marks: (Pick<Place, "id" | "area"> &
      Partial<Place> & { n: number; held?: boolean })[];
  };
  /** What an agent points at, and the Area where that agent is. */
  pointing: { from?: string; things: Place[] };
  /**
   * What the agent does that hears the user. Without `moods` there is none. It is
   * at a `floor`, or `near` what the user looks at, as X and Z. Their voices run
   * over the ground between it and the place `from`.
   */
  assistant: {
    moods: Mood[] | null;
    floor?: string;
    near?: [number, number];
    from?: [number, number];
    steps?: { done: number; running?: boolean };
    touch?: "answered" | "reaches";
  };
  /**
   * One of them got louder, from 0 to 1. With `lift` it still is the same
   * syllable, and 0 is silence.
   */
  level: { who: "you" | "agent"; level: number; lift?: boolean };
  /** The panels that do nothing for now, because the server is gone. */
  resting: { panels: Place[] };
};
export const senses = [
  "reading",
  "pointing",
  "assistant",
  "level",
  "resting",
] as const;
type Render = { hits: Target[]; view: number[] };
declare const ippGrid: {
  times: Times;
  /** How much higher or lower everything on a floor stands, in cells. */
  raiseOf(area: Area, active?: string): number;
  /** How long the ground takes to go to sleep or to wake up. */
  lostSeconds: number;
  createShaders(
    world: IppClient,
    contract: typeof import("@ipp/sdk"),
  ): Promise<Record<string, string>>;
  navigate(
    width: number,
    height: number,
    settings: Settings,
    delta: number[],
  ): number[];
  create(
    host: IppHostClient,
    world: IppClient,
    shaders: Record<string, string>,
    contract: typeof import("@ipp/sdk"),
    reduced: boolean,
  ): {
    render(
      width: number,
      height: number,
      state: Settings,
      areas: Area[],
      change?: string,
    ): Promise<Render>;
    signal(messages: Signal[]): number;
    sense<Kind extends keyof Senses>(kind: Kind, value: Senses[Kind]): number;
    bind(): ReturnType<IppHostClient["bindOutput"]>;
    close(): Promise<void>;
  };
};
export async function createRoom(
  host: IppHostClient,
  world: IppClient,
  reduced: boolean,
  width: number,
  height: number,
  settings: Settings,
) {
  const grid = ippGrid.create(
    host,
    world,
    await ippGrid.createShaders(world, contract),
    contract,
    reduced,
  );
  const frame = await grid.render(width, height, settings, []);
  const output = await grid.bind();
  const still: Times = { build: () => 0, grow: () => 0, fold: 0 };
  const manager = new WorldManager(reduced ? still : ippGrid.times);
  return {
    output,
    frame,
    manager,
    async refresh(
      w: number,
      h: number,
      state: Settings,
      change?: string,
      areas = manager.areas,
    ) {
      // It goes along with every change of the floors.
      const berth = manager.berthIn(areas);
      if (berth) state.berth = berth;
      else delete state.berth;
      this.frame = await grid.render(w, h, state, areas, change);
    },
    signal: grid.signal,
    describe: () => manager.describe(),
    /** How much higher or lower everything on an Area stands, by its address. */
    raised: (active?: string) =>
      Object.fromEntries(
        manager.areas.map((a) => [a.address, ippGrid.raiseOf(a, active)]),
      ),
    sense: grid.sense,
    lostSeconds: ippGrid.lostSeconds,
    navigate: ippGrid.navigate,
    async close() {
      await grid.close();
    },
  };
}
