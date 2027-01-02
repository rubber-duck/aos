// The mark of a message on the tile where it left or arrived, see
// mark-glass.ts. It says what became of it for as long as that is open.
import { type RefObject, useRef, useState } from "react";
import { springs, strength } from "../web/language.mjs";
import { light, Part } from "./controls.tsx";
import { useDriven } from "./drive.tsx";
import { bounds } from "./links.ts";
import { markEdges } from "./mark-glass.ts";
import type { Role } from "./shade.ts";
import type { Services } from "./types.ts";
import { useRaise } from "./way.tsx";
import type { End } from "./ways.ts";

/** The column and the row of the tile at one `end` of a way. */
export function tileAt({ area, edge, tile }: End) {
  const side = edge === "front" || edge === "back";
  return {
    column: side ? tile : edge === "right" ? area.width - 1 : 0,
    row: side ? (edge === "front" ? area.depth - 1 : 0) : tile,
  };
}

const { fresh, steady } = strength;
/**
 * What a mark looks like, from nothing to 1: how much of it is `drawn`, how
 * `open` its front is, how much it came `apart`, how far it is `crossed` out,
 * how `full` it is and the light of its `face` and its `rim`.
 */
const none = {
  drawn: 1,
  open: 0,
  apart: 0,
  crossed: 0,
  full: 0,
  face: 0,
  rim: 0,
};
type Looks = typeof none;
export const marks = {
  /** A question that has no answer. */
  open: { ...none, open: 1, rim: steady },
  /** The other actor has it now. */
  taken: { ...none, full: 1, face: 0.1, rim: 0.4 },
  /** The answer is there, or a transfer runs. */
  full: { ...none, full: 1, face: 0.34, rim: 0.5 },
  crossed: { ...none, crossed: 1, rim: steady },
  /** Nobody knows what happened. */
  apart: { ...none, apart: 1, rim: steady },
  gone: {},
} satisfies Record<string, Partial<Looks>>;

/**
 * `look` names one of the `marks`. Whenever it changes, or `flash` does, its
 * light starts fresh and cools down to that. One that goes just fades, unless it
 * has a `flash`. `by` is whose light it is, and
 * `inside` whose the light is that fills it. A `calm` one was there before the
 * screen, so it does not start fresh.
 */
export function Mark({
  id,
  end,
  look,
  by,
  inside = by,
  flash,
  calm = false,
  services,
}: {
  id: string;
  end: End;
  look: keyof typeof marks;
  by: Role;
  inside?: Role;
  flash?: string | number;
  calm?: boolean;
  services: Services;
}) {
  const { area, edge, corner } = end;
  const { at, size } = bounds(area);
  const { column, row } = tileAt(end);
  const raise = useRaise(services, area.id);
  const to: Partial<Looks> & Pick<Looks, "face" | "rim"> = {
    face: 0,
    rim: 0,
    ...marks[look],
  };
  const strike = `${look} ${flash ?? ""}`;
  const cause = useRef<string>(undefined),
    faced = useRef<string>(undefined);
  if (look !== "gone" || flash !== undefined) cause.current = strike;
  // An open mark has no face that could be fresh.
  if (to.face) faced.current = strike;
  // The first look of a calm mark is no news. The next one is.
  const [known] = useState(calm ? strike : undefined);
  const shape = (["drawn", "open", "apart", "crossed"] as const).map((name) =>
    useDriven(services, to[name] ?? marks.taken[name], {
      ...springs.turn,
      from: name === "open" && look === "open" ? 1 : 0,
    }),
  );
  const freshAt = ({ current }: RefObject<string | undefined>) =>
    current === known ? undefined : current;
  const full = useDriven(services, to.full ?? 1, { ...springs.turn, from: 0 });
  const face = useDriven(services, to.face, {
    ...springs.cool,
    from: 0,
    strike: freshAt(faced),
    at: Math.min(fresh, to.face + 0.65),
  });
  const rim = useDriven(services, to.rim, {
    ...springs.cool,
    from: 0,
    strike: freshAt(cause),
    at: fresh + 0.4,
  });
  return (
    <>
      <Part
        id={id}
        services={services}
        glass="mark"
        blockAsset="unit-block"
        shape={{
          shape: "block",
          bounds: {
            at: [at[0] + column, at[1], at[2] + row],
            size: [1, size[1], 1],
          },
        }}
        tint={light[by]}
        inside={light[inside]}
        lane={[markEdges.indexOf(edge), corner]}
        drawn={shape.map((n) => n.value)}
        fill={[full.value, face.value, rim.value]}
        raise={raise.value}
      />
      {shape.map((n, i) => n.drive([[id, `drawn.${"xyzw"[i]}`]]))}
      {full.drive([[id, "fill.x"]])}
      {face.drive([[id, "fill.y"]])}
      {rim.drive([[id, "fill.z"]])}
      {raise.drive([[id, "raise"]])}
    </>
  );
}
