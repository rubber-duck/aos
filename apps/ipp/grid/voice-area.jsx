// A voice conversation in the World: the way over the ground from the user to
// the floor of the agent that hears them, and the front rows of that floor. The
// tiles rise with the loudness, see voice.js. Whose turn it is can also be seen
// when nobody speaks:
//
// connecting  the way has not reached the floor
// listening   the way is open in the user's light, and the floor has a thin rim
// thinking    the way has turned white, and the front row lies lower
// speaking    the way is white, and the front row stands
// muted       a tile of the way is missing where the user is
import { useImperativeHandle, useMemo, useRef, useState } from "react";
import { springs } from "../web/language.mjs";
import { light, Part } from "./controls.jsx";
import { Run, Spring, useDriven, useHeld } from "./drive.jsx";
import { cuts, groundSpeed, pulseSeconds, pulses } from "./voice.js";

/** How long the way takes to close from the user's end, in seconds. */
const closingSeconds = 1.3;
/** How far the wave opens to both sides, and the most cells a mesh can have. */
const beside = 3,
  most = 32;
/** How high the tiles stand for people who want no motion. */
const still = { level: 0.6, agent: 3 };

const slots = Array.from({ length: pulses }, (_, i) => ({
  age: `voiceAges${i < 4 ? 1 : 2}.${"xyzw"[i % 4]}`,
  level: `voiceLevels${i < 4 ? 1 : 2}.${"xyzw"[i % 4]}`,
}));

/** What the floor shows: who has the turn, and what became of the last words. */
const floorTurns = {
  connecting: [0, 0, 0],
  listening: [1, 1, 0],
  thinking: [1, 1, 1],
  speaking: [-1, 0, 1],
  muted: [0, 0, 0],
};
/**
 * What the way shows: where it begins and how far it reaches, in cells, and how
 * it is cut or, above 0, how much the agent has it.
 */
function wayTurn(turn, span) {
  if (!turn) return [span + 2, span + 1, 0];
  if (turn === "connecting") return [-1, 0.55 * span, 0];
  if (turn === "muted") return [2.6, span + 1, cuts.muted];
  return [-1, span + 1, turn === "listening" ? 0 : 1];
}

/** The ground between both, in whole cells, with the way in its middle. */
function groundOf([sx, sz], [gx, gz]) {
  const across = [
    Math.floor(Math.min(sx, gx) - beside),
    Math.ceil(Math.max(sx, gx) + beside),
  ];
  const along = [Math.floor(gz), Math.ceil(sz + 1)];
  const size = ([low, high]) => Math.max(1, Math.min(most, high - low));
  return {
    at: [across[0], -0.25, along[0]],
    size: [size(across), 0.25, size(along)],
  };
}

function Ground({ id, from, to, turn, inside, opens, services }) {
  const { at, size } = groundOf(from, to);
  const [mx, mz] = [at[0] + size[0] / 2, at[2] + size[2] / 2];
  const span = Math.hypot(to[0] - from[0], to[1] - from[1]);
  const now = wayTurn(turn, span);
  // A way that only moves with the camera does not open again.
  const first = opens ? [-1, -1, 0] : now;
  const [begins, reaches] = [0, 1].map((i) =>
    useDriven(services, now[i], {
      frequency: turn === "connecting" ? 0.7 : turn ? 2.2 : 1.1,
      damping: 1,
      from: first[i],
    }),
  );
  const cut = useDriven(services, now[2], { ...springs.turn, from: first[2] });
  const under = useHeld(services, inside);
  return (
    <>
      <Part
        id={id}
        shape={{ shape: "tiles", bounds: { at, size } }}
        glass="voice"
        services={services}
        tint={light.you}
        lost={services.lost}
        voicePlace={[from[0] - mx, from[1] - mz, to[0] - mx, to[1] - mz]}
        voiceTurn={[begins.value, reaches.value, cut.value, under.value]}
      />
      {begins.drive([[id, "voiceTurn.x"]])}
      {reaches.drive([[id, "voiceTurn.y"]])}
      {cut.drive([[id, "voiceTurn.z"]])}
      {under.drive([[id, "voiceTurn.w"]])}
    </>
  );
}

/** Moves the front rows of the floor `id`, which is authored without a voice. */
function Floor({ id, foot, span, turn, services }) {
  const place = [0, foot, span / groundSpeed].map((to, i) => ({
    path: `voicePlace.${"xyz"[i]}`,
    ...useHeld(services, to, 0),
  }));
  const [who, held, taken] = floorTurns[turn] ?? [0, 0, 0];
  const turns = [
    [who, "voicePlace.w", springs.turn],
    [held, "voiceTurn.z", springs.turn],
    // The agent takes the words over slowly, row by row.
    [
      taken,
      "voiceTurn.w",
      taken ? { ...springs.turn, frequency: 0.7 } : springs.turn,
    ],
  ].map(([to, path, spring]) => ({
    path,
    ...useDriven(services, to, { ...spring, from: 0 }),
  }));
  return [...place, ...turns].map(({ path, drive }) => drive([[id, path]]));
}

/** One syllable: it starts with the number `n` and is as loud as `level`. */
function Pulse({ slot, n, level, targets, services }) {
  const { age, level: path } = slots[slot];
  return (
    <>
      {n > 0 && (
        <Run
          key={n}
          id={`voice-pulse-${n}`}
          contract={services.contract}
          targets={targets}
          keys={{
            [age]: [
              [0, 0],
              [pulseSeconds, 1],
            ],
          }}
        />
      )}
      <Spring
        to={level}
        from={0}
        frequency={7}
        damping={1}
        drives={targets.map((target) => [target, path])}
      />
    </>
  );
}

const silent = Array.from({ length: pulses }, () => ({ n: 0, level: 0 }));
/**
 * Keeps the conversation. In `handle`, `talking` says between whom it is and
 * whose turn it is, and `level` that one of them got louder, see `Senses` in
 * world/room.ts. `on` gives what a floor shows without motion, and `grounds`
 * the parts that belong to the ground.
 */
export function useVoice(handle, services, areas) {
  const [talk, setTalk] = useState();
  const [list, setList] = useState(silent);
  const state = useRef({ n: 0, next: 0 }).current;
  const { reduced } = services;
  const commands = useMemo(
    () => ({
      talking(next) {
        clearTimeout(state.timer);
        const { last } = state;
        state.last = next.turn ? next : undefined;
        if (!next.turn) {
          if (!last) return 0;
          setTalk((old) => old && { ...old, turn: null });
          state.timer = setTimeout(
            () => {
              setTalk();
              setList(silent);
            },
            reduced ? 0 : 1000 * closingSeconds,
          );
          return closingSeconds;
        }
        // The words that the agent has taken are gone when it listens again.
        if (
          next.turn !== last?.turn &&
          ["listening", "muted"].includes(next.turn)
        )
          setList((old) => old.map((one) => ({ ...one, level: 0 })));
        const place = JSON.stringify([next.from, next.to]);
        setTalk((old) => ({
          ...next,
          key: old?.place === place ? old.key : ++state.n,
          opens: old?.place === place ? old.opens : !old,
          place,
        }));
        return pulseSeconds;
      },
      level({ who, level, lift }) {
        if (!state.last) return 0;
        const loud = who === "you" ? level : -level;
        if (reduced)
          setList(
            silent.map(() => ({
              n: 0,
              level: still.level * Math.sign(Math.max(0, loud)),
            })),
          );
        else if (level) {
          if (!lift) state.next++;
          const slot = (state.next + pulses - 1) % pulses;
          const n = lift ? undefined : ++state.n;
          setList((old) =>
            old.map((one, i) =>
              i === slot ? { n: n ?? one.n, level: loud } : one,
            ),
          );
        }
        return pulseSeconds;
      },
    }),
    [state, reduced],
  );
  useImperativeHandle(handle, () => commands, [commands]);

  if (!talk) return { grounds: [], elements: null, on: () => undefined };
  const area = areas.find((a) => a.address === talk.floor);
  const ground = `voice-ground-${talk.key}`;
  const foot = area ? talk.foot - area.depth / 2 : 0;
  const to = talk.to;
  const span = Math.hypot(to[0] - talk.from[0], to[1] - talk.from[1]);
  return {
    grounds: [ground],
    elements: (
      <>
        <Ground
          key={ground}
          id={ground}
          from={talk.from}
          to={to}
          turn={talk.turn}
          inside={area ? area.depth - talk.foot : 0}
          opens={talk.opens}
          services={services}
        />
        {!reduced && area && (
          <Floor
            key={area.id}
            id={area.id}
            foot={foot}
            span={span}
            turn={talk.turn}
            services={services}
          />
        )}
        {!reduced &&
          list.map((one, slot) => (
            <Pulse
              key={`${slot} ${ground} ${area?.id}`}
              slot={slot}
              {...one}
              targets={area ? [ground, area.id] : [ground]}
              services={services}
            />
          ))}
      </>
    ),
    on({ id }) {
      if (!reduced || id !== area?.id) return;
      const [who, held, taken] = floorTurns[talk.turn] ?? [0, 0, 0];
      const levels = list.map((one) => one.level);
      return {
        voiceAges1: [1, 1, 1, 1],
        voiceAges2: [1, 1, 1, 1],
        voiceLevels1: levels.slice(0, 4),
        voiceLevels2: levels.slice(4),
        voicePlace: [0, foot, 0, who < 0 ? -still.agent : who],
        voiceTurn: [0, 0, held, taken],
      };
    },
  };
}
