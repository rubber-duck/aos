// The messages that wait for an agent, as pieces on each other at the right end of
// its floor. They stand like those in the list of agents, so that both can be
// counted. From ten on it is easier to read a number, which has lamps for dots.
import { useState } from "react";
import { pile, springs } from "../web/language.mjs";
import type { Area } from "../world/world-manager";
import { Glass, light, type Parameters } from "./controls.tsx";
import { useDriven } from "./drive.tsx";
import { restKinds } from "./rest-glass.ts";
import type { Services, Size, Vec3 } from "./types.ts";

/** A floor, and what it says about messages and questions. */
type Floor = Size & Partial<Pick<Area, "waits" | "queued">>;

const { most, across } = pile;
const pitch = 0.28,
  piece = 0.22;
/** How large one dot of a number is, and how deep its plate. */
const dot = 0.13,
  plate = 0.08;

/**
 * The column of the front row for it: at the right end, where no panel is behind
 * it, or the next one where nothing waits for the user.
 */
export function pileColumn({
  width,
  waits = [],
}: Pick<Floor, "width" | "waits">) {
  const taken = new Set(waits.map(({ column }) => column));
  for (let column = width - 1; column >= 0; column--)
    if (!taken.has(column)) return column;
  return width - 1;
}

function Piece({
  id,
  there,
  services,
  at: [x, y, z],
  size,
  ...glass
}: {
  id: string;
  there: boolean;
  services: Services;
  at: Vec3;
  size: Vec3;
} & Parameters) {
  const [sx, sy, sz] = size;
  const appear = useDriven(services, there ? 1 : 0, {
    ...springs.rise,
    from: 0,
  });
  return (
    <>
      <Glass
        {...glass}
        id={id}
        services={services}
        glass="rest"
        mesh="unit-block"
        dimensions={size}
        place={{ x, y: y + sy / 2, z, sx, sy, sz }}
        appear={appear.value}
      />
      {appear.drive([[id, "appear"]])}
    </>
  );
}

/** On the floor with this `anchor`, which is its corner. */
export function Pile({
  id,
  area,
  anchor,
  services,
}: {
  id: string;
  area: Floor;
  anchor: string;
  services: Services;
}) {
  const { depth, queued } = area;
  const count = queued?.count ?? 0;
  // Those that are gone fade, so they stay for that.
  const [high, setHigh] = useState(0);
  const needed = Math.max(high, Math.min(count, most));
  if (needed > high) setHigh(needed);
  const [last, setLast] = useState(0);
  if (count > most && count !== last) setLast(count);
  if (!high && !last) return null;
  const x = pileColumn(area) + 0.5;
  const z = depth - 0.5;
  const shared = {
    services,
    parent: anchor,
    // They are the user's words, and wait for the user if the agent may not
    // have them yet.
    tint: light[queued?.held ? "waits" : "you"],
  };
  const digits = String(last).length;
  const wide = (4 * digits - 1) * dot;
  return (
    <>
      {Array.from({ length: high }, (_, i) => {
        const [column, row] = [i % across, Math.floor(i / across)];
        return (
          <Piece
            {...shared}
            key={i}
            id={`${id}-queued-${i}`}
            kind={restKinds.cube}
            signal={[queued?.held ? 1 : 0, 0]}
            there={count <= most && i < count}
            at={[x + (column - (across - 1) / 2) * pitch, row * pitch, z]}
            size={[piece, piece, piece]}
          />
        );
      })}
      {last > 0 && (
        <Piece
          {...shared}
          id={`${id}-queued-count`}
          kind={restKinds.count}
          signal={[queued?.held ? 1 : 0, last]}
          there={count > most}
          // It may be wider than a tile, but not than the floor.
          at={[Math.min(x, area.width - wide / 2 - 0.1), 0, z]}
          size={[wide, 5 * dot, plate]}
        />
      )}
    </>
  );
}
