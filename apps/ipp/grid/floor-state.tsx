// What the tiles of a floor say about its agent, as hooks. Each gives the
// values that the floor is authored with and the elements that move them. See
// work.ts and waiting.ts for what the numbers mean.
import { useRef, useState } from "react";
import type { FloorAnswer, FloorWait } from "@ipp/area";
import { appears, height, springs, strength } from "../web/language.mjs";
import type { ShownArea } from "./area.tsx";
import { type Keys, type Path, Run, useDriven, useHeld } from "./drive.tsx";
import { doorOf } from "./door.ts";
import type { Services, Size } from "./types.ts";
import { claimed as claimedStrength, endSeconds, states } from "./work.ts";
import { columnBits, waitPace } from "./waiting.ts";

const { trace, steady, fresh } = strength;

/**
 * The work of an agent. `state` is one of the `states` or null, `said` changes
 * whenever it is set, `seen` tells that the user looks at it, and `work` is
 * `{done, running, total}` of what is known.
 */
export function useWork(
  { id, state, said, seen, work: steps }: ShownArea,
  services: Services,
) {
  const { done = 0, running = false, total = 0, claimed = false } = steps ?? {};
  // A new turn starts at 0 again, and nothing rolls back for that.
  const turn = useRef({ done, n: 0 });
  if (done < turn.current.done) turn.current.n++;
  turn.current.done = done;
  const restart = {
    strike: claimed ? `${turn.current.n} ${done}` : turn.current.n,
    at: done,
  };
  const all = useDriven(services, done, {
    ...springs.steps,
    ...restart,
    from: 0,
  });
  const cool = useDriven(services, done, {
    ...springs.cooled,
    ...restart,
    from: 0,
  });
  const hand = useDriven(
    services,
    state === "busy" && running ? 1 : 0,
    springs.turn,
  );
  const count = useHeld(services, total);
  const strong = claimed ? claimedStrength : 1;
  const rest = {
    busy: strong,
    error: seen ? strong / 2 : strong,
    done: seen ? 0 : strong,
  };
  const shown = states.map((name) =>
    useDriven(
      services,
      name === state ? rest[name] : 0,
      // The user first sees what happened, and then it calms down.
      name !== state ? springs.turn : seen ? springs.cool : appears[name],
    ),
  );
  const { reduced, contract } = services;
  const over = state === "error" || state === "done";
  return {
    values: {
      work: [all.value, cool.value, hand.value, count.value],
      states: [...shown.map((n) => n.value), 0],
      ended: over && reduced ? [1, 1] : [0, 0],
    },
    elements: (
      <>
        {all.drive([[id, "work.x"]])}
        {cool.drive([[id, "work.y"]])}
        {hand.drive([[id, "work.z"]])}
        {count.drive([[id, "work.w"]])}
        {shown.map((n, i) => n.drive([[id, `states.${"xyz"[i]}`]]))}
        {over && !reduced && (
          <Run
            key={`${state} ${said}`}
            id={`${id}-ended-${said}`}
            contract={contract}
            targets={[id]}
            keys={{
              [state === "error" ? "ended.x" : "ended.y"]: [
                [0, 0],
                [endSeconds[state], 1],
              ],
            }}
          />
        )}
      </>
    ),
  };
}

// An application that only says that it waits, and not where, gets a flag
// beside its door.
const anywhere = ({ width, depth }: Size): FloorWait => ({
  id: "",
  column: Math.min(width - 1, doorOf(width) + 1),
  row: depth - 1,
});

/** The path that is drawn, and what became of it. */
type Shown = {
  wait?: FloorWait;
  /** Counts the paths. */
  n: number;
  over?: boolean;
  /** The answer, if somebody saw one. */
  told?: FloorAnswer;
  /** The whole path is there almost at once. */
  whole?: boolean;
  /** The light of the answer has run. */
  ended?: boolean;
};
/**
 * What waits for the user on a floor: `waits` is a list of `{id, column, row}`,
 * the newest last, where `row` is the first one in front of the element. When
 * one goes, `answer` can tell `{id, no, shell}`: it was declined, and it was
 * answered in the Shell. Without that nobody saw an answer, so no light runs.
 */
export function useWaits(
  area: ShownArea,
  services: Services,
  called: string | undefined,
) {
  const { id, width, depth, state, seen, answer } = area;
  const waits: FloorWait[] = area.waits?.length
    ? area.waits.map((wait) => ({
        id: wait.id,
        column: Math.min(wait.column, width - 1),
        row: Math.min(wait.row, depth - 1),
      }))
    : state === "attention"
      ? [anywhere(area)]
      : [];
  const pointed = waits.find((w) => w.id === called);
  const newest = pointed ?? waits.at(-1);
  const { reduced, contract } = services;
  // The one that is drawn. It keeps its place while its answer runs, which is
  // `told`, and after that until there is another one.
  const [shown, setShown] = useState<Shown>({ wait: newest, n: 0 });
  const before = useRef(waits);
  const isOpen = (wait: FloorWait) => waits.some((w) => w.id === wait.id);
  const answered = before.current.find(
    (w) => w.id === answer?.id && !isOpen(w),
  );
  before.current = waits;
  let now = shown;
  if (answered && (now.over || now.wait?.id !== answered.id))
    // It was not the one that is drawn. Its way is there almost at once.
    now = {
      wait: answered,
      over: true,
      told: answer,
      whole: true,
      n: shown.n + 1,
    };
  else if (now.wait && !now.over && !isOpen(now.wait))
    now = { ...shown, over: true, told: answered && answer };
  if (
    newest &&
    !(now.told && !now.ended && !reduced) &&
    (now.over ||
      now.wait?.id !== newest.id ||
      now.wait.column !== newest.column ||
      now.wait.row !== newest.row)
  )
    now = { wait: newest, n: shown.n + 1 };
  if (now !== shown) setShown(now);
  const { wait, over = false, told, n } = now;
  const answers = told && !reduced;
  const { column = 0, row = 0 } = wait ?? {};
  const tiles = depth - row;
  const no = told?.no === true,
    shell = told?.shell === true;
  const up = over
    ? 0
    : pointed
      ? height.flag + 0.1
      : seen
        ? height.flagSeen
        : height.flag;
  // The flag stands once the light has come to it. Another one starts anew.
  const flag = useDriven(services, wait && !over ? up : 0, {
    ...springs.rise,
    from: 0,
    strike: n,
    at: 0,
  });
  const more = waits.length > (over ? 0 : 1);
  const others = useDriven(services, more ? height.flagSeen : 0, {
    ...springs.rise,
    from: 0,
  });
  // New light calms down, and once more when the user has seen it.
  const level = seen && !pointed ? trace : steady;
  const trail = useDriven(
    services,
    over ? (told ? fresh : 0) : wait ? level : 0,
    { ...springs.cool, from: fresh, strike: n, at: fresh },
  );
  const place = [column, row].map((to) => useHeld(services, to));
  const columns = columnBits(
    waits.filter((w) => w.id !== wait?.id).map((w) => w.column),
  ).map((to) => useHeld(services, to));
  const run = (
    path: Path,
    to: number,
    speed = 1,
    after = 0,
  ): Record<Path, Keys> => ({
    [path]: [
      ...(after ? ([[0, 0]] satisfies Keys) : []),
      [after, 0],
      [after + (waitPace * to) / speed, to],
    ],
  });
  const agentAfter = shell ? 0.2 : waitPace * tiles;
  const reach = depth + 3;
  return {
    values: {
      waitWay: [
        place[0].value,
        place[1].value,
        // Without motion the light is there at once.
        wait && !over && reduced ? reach : 0,
        trail.value,
      ],
      waitFlag: [flag.value, columns[0].value, columns[1].value, others.value],
      waitHand: [0, (no ? 1 : 0) + (shell ? 2 : 0), 0],
    },
    elements: (
      <>
        {wait && !reduced && (
          <Run
            key={`way ${n}`}
            id={`${id}-way-${n}`}
            contract={contract}
            targets={[id]}
            keys={run("waitWay.z", reach, now.whole ? 40 : 1)}
          />
        )}
        {answers && (
          <Run
            key={`answer ${n}`}
            id={`${id}-answer-${n}`}
            contract={contract}
            targets={[id]}
            keys={{
              ...run("waitHand.x", tiles + 9),
              ...(!no && run("waitHand.z", tiles + 5, 0.75, agentAfter)),
            }}
            onEnd={() =>
              setShown((old) => (old.n === n ? { ...old, ended: true } : old))
            }
          />
        )}
        {flag.drive([[id, "waitFlag.x"]])}
        {others.drive([[id, "waitFlag.w"]])}
        {trail.drive([[id, "waitWay.w"]])}
        {place.map((n, i) => n.drive([[id, `waitWay.${"xy"[i]}`]]))}
        {columns.map((n, i) => n.drive([[id, `waitFlag.${"yz"[i]}`]]))}
      </>
    ),
  };
}
