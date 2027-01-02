// Draws a way over the ground, see ways.ts and way-glass.ts: the ground itself
// and the edges of the floors at both ends, which it climbs.
import { createContext, useContext, useEffect, useRef } from "react";
import { height, springs } from "../web/language.mjs";
import { type Parameters, Part } from "./controls.tsx";
import { useDriven } from "./drive.tsx";
import { bounds } from "./links.ts";
import type { MaterialName } from "./materials.ts";
import type { Floor, Services, Vec2 } from "./types.ts";
import {
  type End,
  type Ends,
  groundOf,
  isBlocked,
  measure,
  type Way as WayData,
  wayOf,
} from "./ways.ts";
import { wayKinds } from "./way-glass.ts";

/** The id of the floor that has the user's focus. It stands higher. */
export const Focus = createContext<string | undefined>(undefined);
/** How much higher the floor `id` stands, as a number that is driven. */
export const useRaise = (services: Services, id: string, leaving = false) =>
  useDriven(
    services,
    useContext(Focus) === id && !leaving ? height.focus : 0,
    springs.rise,
  );

/** A way with its number, and whether even the best one runs through a floor. */
type Kept = { way: WayData; walled: boolean; n: number };

/**
 * Gives the ways of lines that stay: `of(key, ends)` is the same one each time,
 * until a floor stands on it. Then there is another one with a new number `n`.
 */
export function useWays(areas: readonly (Floor & { held?: boolean })[]) {
  const last = useRef(new Map<string, Kept>());
  const now = new Map<string, Kept>();
  useEffect(() => {
    last.current = now;
  });
  // One that is carried is not there yet.
  const there = areas.filter((area) => !area.held);
  return (key: string, ends: Ends) => {
    let one = last.current.get(key);
    if (!one || (!one.walled && isBlocked(one.way, there))) {
      const way = wayOf(ends, there);
      const walled = isBlocked(way, there);
      one = { way, walled, n: (one?.n ?? 0) + 1 };
    }
    now.set(key, one);
    return one;
  };
}

/** The parts of a way, for what moves them. */
export const partsOf = (id: string): [string, string, string] => [
  id,
  `${id}-start`,
  `${id}-end`,
];

function Edge({
  id,
  end,
  lane,
  services,
  ...props
}: {
  id: string;
  services: Services;
  glass: MaterialName;
  end: End;
  lane: Vec2;
} & Parameters) {
  const { area, edge, offset } = end;
  const raise = useRaise(services, area.id);
  const cell = Math.floor(offset);
  // A transfer runs over the middle of a tile.
  const aside = offset - cell;
  const along = edge === "front" || edge === "back" ? "x" : "z";
  return (
    <>
      <Part
        {...props}
        services={services}
        id={id}
        blockAsset={`way-${edge}`}
        shape={{
          shape: "drop",
          port: { on: bounds(area), edge, offset: cell },
        }}
        shift={{ [along]: aside }}
        lane={[...lane, 0, 0]}
        raise={raise.value}
      />
      {raise.drive([[id, "raise"]])}
    </>
  );
}

/**
 * The other props are the parameters that all three parts have in common. A way
 * that stays gets `lost` from the services and is among the `grounds` of the
 * World, which take part in what the ground does.
 */
export function Way({
  id,
  way,
  kind = wayKinds.run,
  ...props
}: {
  id: string;
  services: Services;
  way: WayData;
  kind?: number;
} & Parameters) {
  const { ground, up, down } = measure(way);
  const [, start, end] = partsOf(id);
  return (
    <>
      <Part
        {...props}
        id={id}
        glass="way"
        kind={kind}
        blockAsset="way-ground"
        shape={groundOf(way)}
        way={[way.from, way.to, way.left, way.right]}
        lane={[way.turn, way.alongZ ? 1 : 0, way.last, way.aside]}
      />
      {kind !== wayKinds.warm && (
        <>
          <Edge
            {...props}
            id={start}
            glass="way"
            kind={kind + 1}
            end={way.start}
            lane={[0, -up]}
          />
          <Edge
            {...props}
            id={end}
            glass="way"
            kind={kind + 1}
            end={way.end}
            lane={[ground, ground + down]}
          />
        </>
      )}
    </>
  );
}
