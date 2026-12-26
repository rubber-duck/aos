import type { IppClient, IppHostClient } from "@ipp/sdk";
import * as contract from "@ipp/sdk";
import type { Placement } from "@ipp/area";
import { WorldManager, type Area } from "./world-manager";

export type Settings = {
  view: string;
  pose?: number[];
  active?: string;
  bloom: boolean;
};
type Target = {
  x: number;
  y: number;
  width: number;
  height: number;
  action: string;
  address: string;
};
/** A message that a host accepted. Its ends are addresses. */
export type Signal = {
  from: string;
  to: string;
  reply: boolean;
  failed: boolean;
};
type Render = { hits: Target[]; view: number[]; traces: string[] };
declare const ippGrid: {
  buildSeconds(area: Placement): number;
  glassProgram(
    world: IppClient,
    contract: typeof import("@ipp/sdk"),
  ): Promise<string>;
  navigate(
    width: number,
    height: number,
    settings: Settings,
    delta: number[],
  ): number[];
  create(
    host: IppHostClient,
    world: IppClient,
    shader: string,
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
    await ippGrid.glassProgram(world, contract),
    contract,
    reduced,
  );
  const frame = await grid.render(width, height, settings, []);
  const output = await grid.bind();
  const manager = new WorldManager(reduced ? () => 0 : ippGrid.buildSeconds);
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
      this.frame = await grid.render(w, h, state, areas, change);
    },
    signal: grid.signal,
    navigate: ippGrid.navigate,
    async close() {
      await grid.close();
    },
  };
}
