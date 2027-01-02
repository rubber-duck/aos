// The ground remembers where light has run. Every message warms its way a
// little, and it takes minutes to cool, so the ways that are used a lot stand
// out. Only lights that were really there count: after the page is loaded again
// the ground is cold.
import { useRef, useState } from "react";
import { springs } from "../web/language.mjs";
import { light } from "./controls.tsx";
import { useDriven } from "./drive.tsx";
import type { Floor, Services } from "./types.ts";
import { Way } from "./way.tsx";
import { wayKinds } from "./way-glass.ts";
import { isBlocked, type Way as WayData, wayOf } from "./ways.ts";

/** A way that keeps some warmth. `from` and `to` are where its floors stood. */
type Warmed = {
  key: string;
  from: string;
  to: string;
  way: WayData;
  /** How warm it was at `since`, in seconds as performance.now() counts. */
  level: number;
  since: number;
  rises: boolean;
};

/** How much of what is still missing one light adds. */
const each = 0.1;
/** How long a way takes to get warm, and until nothing is left, in seconds. */
const warmSeconds = 1,
  coldSeconds = 300;
/** What the spring has left of 1 after some seconds. */
function left(seconds: number) {
  const t = 2 * Math.PI * springs.forget.frequency * seconds;
  return (1 + t) * Math.exp(-t);
}

function Warm({
  id,
  way,
  level,
  rises,
  services,
}: Pick<Warmed, "way" | "level" | "rises"> & {
  id: string;
  services: Services;
}) {
  const heat = useDriven(services, rises || services.reduced ? level : 0, {
    ...(rises ? springs.turn : springs.forget),
    from: 0,
  });
  return (
    <>
      <Way
        id={id}
        way={way}
        services={services}
        kind={wayKinds.warm}
        tint={light.agent}
        heat={heat.value}
        lost={services.lost}
      />
      {heat.drive([[id, "heat"]])}
    </>
  );
}

const placeOf = ({ id, x, z, width, depth }: Floor) =>
  [id, x, z, width, depth].join(" ");
/** `add` warms the way between two floors that `count` messages have taken. */
export function useWarmth(services: Services, areas: readonly Floor[]) {
  const [ways, setWays] = useState<Warmed[]>([]);
  const latest = useRef(areas);
  latest.current = areas;
  const here = new Set(areas.map(placeOf));
  // One that has lost a floor, or has another one on it now, is not there.
  const shown = ways.filter(
    ({ from, to, way }) =>
      here.has(from) && here.has(to) && !isBlocked(way, areas),
  );
  const [add] = useState(() => (used: WayData, count: number) => {
    const [from, to] = [used.start.area, used.end.area].map(placeOf);
    const key = `${from} ${to}`;
    const now = performance.now() / 1000;
    const change = (next: (known?: Warmed) => Warmed | undefined) =>
      setWays((old) => {
        const known = old.find((w) => w.key === key);
        const changed = next(known);
        return [
          ...old.filter((w) => w !== known),
          ...(changed ? [changed] : []),
        ];
      });
    change((known) => {
      const had = known ? known.level * left(now - known.since) : 0;
      const level = 1 - (1 - had) * (1 - each) ** count;
      const ends = { from: used.start.area, to: used.end.area };
      const way = known?.way ?? wayOf(ends, latest.current);
      return { key, from, to, way, level, since: now, rises: true };
    });
    const later = (
      seconds: number,
      next: (known: Warmed) => Warmed | undefined,
    ) =>
      setTimeout(
        () => change((known) => (known?.since === now ? next(known) : known)),
        1000 * seconds,
      );
    later(warmSeconds, (known) => ({ ...known, rises: false }));
    later(coldSeconds, () => undefined);
  });
  const idOf = ({ key }: Pick<Warmed, "key">) =>
    `warm-${key.replaceAll(" ", "_")}`;
  return {
    add,
    grounds: shown.map(idOf),
    elements: shown.map(({ way, level, rises, ...one }) => (
      <Warm key={one.key} id={idOf(one)} {...{ way, level, rises, services }} />
    )),
  };
}
