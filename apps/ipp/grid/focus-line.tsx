// The one line of light around the floor that has the user's focus. When the
// focus goes to another floor the line leaves the first one, runs over the
// ground and closes around the next, just as long as the camera needs. A floor
// that is carried takes its line along.
import { useEffect, useState } from "react";
import { Asset } from "@ipp/react";
import { height, springs, strength } from "../web/language.mjs";
import type { Area } from "../world/world-manager";
import { baseOf } from "./area.tsx";
import { glideSeconds } from "./carry.tsx";
import { Glass, light } from "./controls.tsx";
import { Run, useDriven } from "./drive.tsx";
import { flightKeys, flightSeconds, lineMesh } from "./focus.ts";
import { bounds } from "./links.ts";
import { lift } from "./tiles.ts";
import type { Floor, Services } from "./types.ts";
import { depthOf, lifted } from "./underfoot.ts";
import { wayOf } from "./ways.ts";

const identity = (bytes: Uint8Array<ArrayBuffer>) => bytes;
const size = ({ width, depth, elevation }: Floor) =>
  JSON.stringify([width, depth, elevation]);

function Line({
  id,
  from,
  to,
  areas,
  on,
  held,
  services,
}: {
  id: string;
  from?: Floor;
  to: Floor;
  areas: readonly Floor[];
  on: boolean;
  held?: boolean;
  services: Services;
}) {
  const { reduced, contract } = services;
  // It is drawn once, for where the floors stand then. After that it goes where
  // the floor `to` goes.
  const [{ data, keys, all, one, two, place }] = useState(() => {
    const flies = from && !reduced;
    const mesh = flies
      ? lineMesh(bounds(from), bounds(to), wayOf({ from, to }, areas))
      : lineMesh(bounds(to));
    return {
      data: lifted(mesh.bytes, depthOf("focus")),
      keys: flies && flightKeys(mesh),
      all: mesh.first,
      one: mesh.one,
      two: mesh.two,
      place: { x: -to.x, y: -depthOf("focus"), z: -to.z },
    };
  });
  const [landed, setLanded] = useState(!keys);
  useEffect(() => {
    if (!keys) return;
    const timer = setTimeout(() => setLanded(true), 1000 * flightSeconds);
    return () => clearTimeout(timer);
  }, [keys]);
  const first = useDriven(services, keys ? 0 : height.focus, {
    ...springs.rise,
    from: keys ? height.focus : 0,
  });
  const second = useDriven(services, keys ? height.focus : 0, {
    ...springs.rise,
    from: 0,
  });
  const up = useDriven(services, held ? lift : 0, { ...springs.rise, from: 0 });
  const level = useDriven(
    services,
    on ? (landed ? strength.steady + 0.1 : 1) : 0,
    {
      ...(landed && on ? springs.cool : springs.touch),
      from: keys ? 1 : 0,
    },
  );
  const moving = useDriven(services, landed ? 0 : 1, springs.turn);
  return (
    <>
      <Asset id={id} data={data} encode={identity} kind={1} />
      <Glass
        id={`${id}-line`}
        glass="focus"
        mesh={id}
        parent={baseOf(to.id)}
        place={place}
        services={services}
        tint={light.you}
        part={keys ? [keys.tail[0][1], keys.head[0][1]] : [-all - 1, 1]}
        raises={[first.value + (keys ? 0 : up.value), second.value + up.value]}
        level={[level.value, moving.value]}
        one={one}
        two={two}
      />
      {keys && (
        <Run
          id={`${id}-flight`}
          contract={contract}
          targets={[`${id}-line`]}
          keys={{ "part.x": keys.tail, "part.y": keys.head }}
        />
      )}
      {first.drive([[`${id}-line`, "raises.x"]])}
      {second.drive([[`${id}-line`, "raises.y"]])}
      {/* Of its own, because it moves the same number. */}
      <>{up.drive([[`${id}-line`, keys ? "raises.y" : "raises.x"]])}</>
      {level.drive([[`${id}-line`, "level.x"]])}
      {moving.drive([[`${id}-line`, "level.y"]])}
    </>
  );
}

/** The line that is drawn now. */
type Drawn = {
  n: number;
  from?: Floor;
  to?: Floor;
  /** The size that it has been drawn for. */
  of?: string;
  waits?: boolean;
};
/** Stands around the floor called `focus`, if there is one. */
export function FocusLine({
  areas,
  focus,
  services,
}: {
  areas: readonly Area[];
  focus?: string;
  services: Services;
}) {
  const to = areas.find((a) => a.id === focus);
  const [line, setLine] = useState<Drawn>({ n: 0 });
  // Until a floor of another size is at rest, its new line waits.
  const [ready, setReady] = useState<number>();
  let now = line;
  if (to && line.to?.id !== to.id) {
    const from = areas.find((a) => a.id === line.to?.id);
    now = {
      n: line.n + 1,
      from: line.of === (from && size(from)) ? from : undefined,
      to,
      of: size(to),
    };
  } else if (to && line.of !== size(to)) {
    now = { n: line.n + 1, to, of: size(to), waits: true };
  } else if (!to && line.to) now = { n: line.n };
  if (now !== line) setLine(now);
  const { n, waits } = now;
  useEffect(() => {
    if (!waits) return;
    const timer = setTimeout(
      () => setReady(n),
      services.reduced ? 0 : 1000 * glideSeconds,
    );
    return () => clearTimeout(timer);
  }, [n, waits, services.reduced]);
  if (!now.to) return null;
  return (
    <Line
      key={n}
      id={`focus-${n}`}
      from={now.from}
      to={now.to}
      areas={areas}
      on={!waits || ready === n}
      held={to?.held}
      services={services}
    />
  );
}
