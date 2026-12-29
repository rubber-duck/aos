// The one line of light around the floor that has the user's focus. When the
// focus goes to another floor the line leaves the first one, runs over the
// ground and closes around the next, just as long as the camera needs.
import { useEffect, useMemo, useState } from "react";
import { Asset } from "@ipp/react";
import { height, springs, strength } from "../web/language.mjs";
import { glideSeconds } from "./carry.jsx";
import { Glass, light } from "./controls.jsx";
import { Run, useDriven } from "./drive.jsx";
import { flightKeys, flightSeconds, lineMesh } from "./focus.js";
import { bounds } from "./links.js";
import { depthOf, lifted } from "./underfoot.js";
import { wayOf } from "./ways.js";

const identity = (bytes) => bytes;
const place = ({ x, z, width, depth, elevation }) =>
  JSON.stringify([x, z, width, depth, elevation]);

function Line({ id, from, to, areas, on, services }) {
  const { reduced, contract } = services;
  // Its ends stay where they were when it was drawn.
  const [{ data, keys, all, one, two }] = useState(() => {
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
        place={{ y: -depthOf("focus") }}
        services={services}
        tint={light.you}
        part={keys ? [keys.tail[0][1], keys.head[0][1]] : [-all - 1, 1]}
        raises={[first.value, second.value]}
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
      {level.drive([[`${id}-line`, "level.x"]])}
      {moving.drive([[`${id}-line`, "level.y"]])}
    </>
  );
}

/** Stands around the floor called `focus`, if there is one. */
export function FocusLine({ areas, focus, services }) {
  const to = areas.find((a) => a.id === focus);
  const [line, setLine] = useState({ n: 0 });
  // While a floor is carried and until it is at rest, the line waits.
  const [moved, setMoved] = useState();
  let now = line;
  if (to && line.to?.id !== to.id) {
    const from = areas.find((a) => a.id === line.to?.id);
    now = {
      n: line.n + 1,
      from: line.at === (from && place(from)) ? from : undefined,
      to,
      at: place(to),
    };
  } else if (to && line.at !== place(to)) {
    now = { n: line.n + 1, to, at: place(to), waits: true };
  } else if (!to && line.to) now = { n: line.n };
  if (now !== line) setLine(now);
  const { n, at, waits } = now;
  useEffect(() => {
    if (!waits) return;
    const timer = setTimeout(
      () => setMoved(n),
      services.reduced ? 0 : 1000 * glideSeconds,
    );
    return () => clearTimeout(timer);
  }, [n, waits, services.reduced]);
  const others = useMemo(() => areas, [at]);
  if (!now.to) return null;
  return (
    <Line
      key={n}
      id={`focus-${n}`}
      from={now.from}
      to={now.to}
      areas={others}
      on={!to?.held && (!waits || moved === n)}
      services={services}
    />
  );
}
