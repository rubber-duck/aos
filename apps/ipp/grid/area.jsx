// A floor of the World with everything that it shows, and the place where the
// World of its application is attached.

import { AttachedWorld, Entity, Transform } from "@ipp/react";
import { useState } from "react";
import { height, springs } from "../web/language.mjs";
import {
  breakSeconds,
  changing,
  closing,
  ended,
  entryOf,
  foldSeconds,
  opening,
} from "./arrival.js";
import { Carry } from "./carry.jsx";
import { GridArea, light } from "./controls.jsx";
import { Run, useDriven, useHeld } from "./drive.jsx";
import { useWaits, useWork } from "./floor-state.jsx";
import { bounds } from "./links.js";
import { linearColor } from "./shade.js";
import { lift } from "./tiles.js";
import { partsOf, useRaise, Way } from "./way.jsx";
import { spacing, tail, wayHeads } from "./way-glass.js";
import { measure, wayOf } from "./ways.js";

const spatial = { mode: "spatial" };
const child = {
  create: {
    temporary: true,
    selectedSystems: [
      "ipp.animation",
      "ipp.asset-dependencies",
      "ipp.hierarchy",
      "ipp.look-at",
      "ipp.final-propagation",
      "ipp.geometry",
      "ipp.surface",
      "ipp.world-attachment",
      "ipp.camera",
      "ipp.render",
    ],
  },
};
const stands = { kind: "stands", room: [0, 0, 0, 0], times: ended(false) };
const sizeOf = ({ x, z, width, depth }) => ({ x, z, width, depth });
const sameSize = (a, b) => a.width === b.width && a.depth === b.depth;

/**
 * Whether a floor opens, stands, changes its size or closes, and the `plan` of
 * its tiles for that. `drawn` is the size it is drawn with, because one that
 * shrinks still has its old tiles.
 */
function useLife(area, owner, areas, leaving, { reduced }) {
  const wayTo = () => owner && wayOf({ from: owner, to: area }, areas);
  const opens = () => {
    if (reduced) return { ...stands, drawn: sizeOf(area) };
    const way = wayTo();
    const entry = way ? entryOf(area, way.end) : [0, area.depth / 2];
    const length = way ? measure(way).ground : 0;
    const plan = opening(area, entry, length, way?.alongZ);
    return { ...plan, kind: "opens", drawn: sizeOf(area), way };
  };
  const [life, setLife] = useState(() => ({
    ...(area.restored ? { ...stands, drawn: sizeOf(area) } : opens()),
    n: 0,
  }));
  const [size, setSize] = useState(sizeOf(area));
  let now = life;
  const next = (plan) => {
    now = { ...plan, n: now.n + 1 };
  };
  if (!leaving && now.kind === "closes") {
    // An actor has something to say again before its tile was gone.
    next(opens());
    setSize(sizeOf(area));
  } else if (!leaving && !sameSize(size, area)) {
    if (reduced) next({ ...stands, drawn: sizeOf(area) });
    else if (area.width >= size.width && area.depth >= size.depth)
      next({ ...changing(area, size), kind: "grows", drawn: sizeOf(area) });
    else if (area.width <= size.width && area.depth <= size.depth)
      next({
        ...changing(size, area, true),
        kind: "shrinks",
        drawn: size,
        smaller: sizeOf(area),
      });
    else next({ ...stands, drawn: sizeOf(area) });
    setSize(sizeOf(area));
  } else if (leaving && now.kind !== "closes") {
    const way = wayTo();
    next({
      ...closing(area, way ? entryOf(area, way.end) : [0, 0], way?.alongZ),
      kind: "closes",
      drawn: now.drawn,
      way,
    });
  }
  if (now !== life) setLife(now);
  return [
    now,
    () =>
      setLife((old) =>
        old.n === now.n
          ? { ...stands, n: old.n + 1, drawn: old.smaller ?? old.drawn }
          : old,
      ),
  ];
}

/**
 * The user's hand on the tiles, see hand.js: `to` is where the pointer is, in
 * cells from the middle, and whether it is pressed.
 */
function useHand(to, services) {
  const [last, setLast] = useState({ x: 0, z: 0, n: 0 });
  let now = last;
  // The hill follows the pointer, but it does not come from where it was the
  // last time. Without a pointer it lies down in its place.
  if (to && !(last.on && last.x === to.x && last.z === to.z))
    now = { x: to.x, z: to.z, on: true, n: last.on ? last.n : last.n + 1 };
  else if (!to && last.on) now = { ...last, on: false };
  if (now !== last) setLast(now);
  const place = (at) => ({
    ...springs.touch,
    from: 0,
    strike: now.n || undefined,
    at,
  });
  const all = [
    useDriven(services, now.x, place(now.x)),
    useDriven(services, now.z, place(now.z)),
    useDriven(services, to ? 1 : 0, { ...springs.touch, from: 0 }),
    useDriven(services, to?.pressed ? 1 : 0, { ...springs.press, from: 0 }),
  ];
  return {
    value: all.map((n) => n.value),
    drive: (id) => all.map((n, i) => n.drive([[id, `hand.${"xyzw"[i]}`]])),
  };
}

/**
 * The light that opens a floor and goes back to its owner in the end. It is a
 * message, only faster over the edges.
 */
function OpeningLight({ id, life, services }) {
  const { way, kind, arrives, gone } = life;
  const { up, whole } = measure(way);
  const parts = partsOf(id);
  const opens = kind === "opens";
  const end = whole - up;
  const [seconds, delay] = opens
    ? [arrives, 0]
    : [0.36, Math.max(0, gone - 0.1)];
  const speed = whole / seconds;
  // On its way back the tail is in front of the light, so it is a bar.
  const keys = opens
    ? [
        [0, -up],
        [(whole + tail + 1) / speed, end + tail + 1],
      ]
    : [
        [0, end],
        [(whole + 1) / speed, -up - 1],
      ];
  return (
    <>
      <Way
        id={id}
        way={way}
        services={services}
        tint={light.agent}
        trail={light.glass}
        head={[opens ? wayHeads.point : wayHeads.bar, 1, spacing]}
        run={[keys[0][1], -up - 99, 0, 0]}
      />
      <Run
        id={`${id}-run`}
        contract={services.contract}
        delay={delay}
        targets={parts}
        keys={{ "run.x": keys }}
      />
    </>
  );
}

/** What only moves over the ground with a floor, like the line around it. */
export const baseOf = (id) => `${id}-base`;

const zero = [0, 0, 0, 0];
// Whatever stands on a floor goes flat on it, ever faster, and stays upright.
const folds = Array.from({ length: 9 }, (_, i) => [
  (foldSeconds * i) / 8,
  Math.max(1 / 1024, 1 - (i / 8) ** 2),
]);
/**
 * `owner` is the Area of the agent that opened it, and `doors` and `held` what
 * messages do to it. `hand` is the user's pointer on its tiles. With `leaving`
 * it closes and calls `onGone` in the end.
 * `simple` floors stand for an actor and have no World of their own. `voice` is
 * what a conversation does to the tiles.
 */
export function Area({
  area,
  owner,
  areas,
  doors = zero,
  held: tiles = [0, 0],
  hand,
  leaving = false,
  simple = false,
  voice,
  onGone,
  services,
}) {
  const { contract, reduced, lost } = services;
  const { id, x, z, at, elevation, ref, held, broken, folded } = area;
  const anchor = `${id}-anchor`;
  // The floor stays authored where it was at first. Springs move it.
  const [first] = useState({ x, z });
  const [life, finish] = useLife(area, owner, areas, leaving, services);
  const { kind, n, drawn, room, times, way } = life;
  // Its clip has ended, and the floor itself says how. Only then it can go.
  const [over, end] = useState();
  const home = { ...area, ...drawn, ...(reduced ? { x, z } : first) };
  const box = bounds(home);
  const parts = [`${id}-light`, ...(box.at[1] > 0 ? [`${id}-support`] : [])];
  const all = [id, ...parts];
  const raise = useRaise(services, id, leaving);
  const carried = held && !leaving;
  const hold = useDriven(services, carried ? 1 : 0, springs.rise);
  const up = useDriven(services, carried ? lift : 0, springs.rise);
  const level = useHeld(services, elevation);
  // Its application is gone, so its panel sinks down to the tiles.
  const sink = useDriven(services, broken ? height.pressed : 0, {
    ...springs.turn,
    from: 0,
  });
  const pointer = useHand(
    leaving || held || broken ? undefined : hand,
    services,
  );
  const work = useWork(area, services);
  const waits = useWaits(
    leaving ? { ...area, waits: [], state: null } : area,
    services,
    area.called,
  );
  const door = doors.map((to) =>
    useDriven(services, leaving ? 0 : to, springs.rise),
  );
  const moves = kind !== "stands" && !reduced;
  const back = kind === "shrinks" || kind === "closes";
  return (
    <>
      <GridArea
        id={id}
        {...box}
        services={services}
        tint={area.color ? linearColor(area.color) : light.glass}
        lost={lost}
        raise={raise.value}
        carry={[0, 0, hold.value]}
        appear={moves && !back ? 0 : 1}
        arrivalRoom={room}
        arrivalTimes={moves && over === n ? ended(back) : times}
        arrivalLight={
          kind === "closes" && !way
            ? light.glass
            : light[owner || simple ? "agent" : "you"]
        }
        floor={{
          ...work.values,
          ...waits.values,
          ...voice,
          doors: door.map((d) => d.value),
          heldTiles: tiles,
          hand: pointer.value,
          broken: broken && reduced ? 1 : 0,
        }}
      />
      {moves && (
        <Run
          key={n}
          id={`${id}-life-${n}`}
          contract={contract}
          targets={all}
          keys={{
            appear: [
              [0, back ? 1 : 0],
              [life.seconds, back ? 0 : 1],
            ],
          }}
          onEnd={() => end(n)}
          onOver={kind === "closes" ? onGone : finish}
        />
      )}
      {way && moves && (
        <OpeningLight
          key={`light ${n}`}
          id={`${id}-light-${n}`}
          life={life}
          services={services}
        />
      )}
      {broken && !reduced && (
        <Run
          id={`${id}-broken`}
          contract={contract}
          targets={[id]}
          keys={{
            broken: [
              [0, 0],
              [breakSeconds, 1],
            ],
          }}
        />
      )}
      {work.elements}
      {waits.elements}
      {door.map((d, i) => d.drive([[id, `doors.${"xyzw"[i]}`]]))}
      {raise.drive([
        ...all.map((part) => [part, "raise"]),
        ...(simple ? [] : [[anchor, "Transform.y"]]),
      ])}
      {hold.drive(all.map((part) => [part, "carry.z"]))}
      {pointer.drive(id)}
      {!simple && (
        <>
          <Entity id={anchor}>
            <Transform
              x={home.x}
              y={level.value + raise.value + up.value + sink.value}
              z={home.z}
            />
          </Entity>
          {up.drive([[anchor, "Transform.y"]])}
          {/* Each of its own, because they all move the same number. */}
          <>{sink.drive([[anchor, "Transform.y"]])}</>
          <>{level.drive([[anchor, "Transform.y"]])}</>
          {folded && !reduced && (
            <Run
              id={`${id}-folds`}
              contract={contract}
              targets={[anchor]}
              keys={{ "Transform.sy": folds }}
            />
          )}
          <Entity id={baseOf(id)}>
            <Transform x={home.x} z={home.z} />
          </Entity>
          {!reduced && (
            <Carry
              id={id}
              parts={[anchor, baseOf(id), ...parts]}
              held={carried}
              {...(at ?? { x, z })}
            />
          )}
          {!leaving && (
            <AttachedWorld
              ref={ref}
              anchor={anchor}
              child={child}
              attachment={spatial}
            />
          )}
        </>
      )}
    </>
  );
}
