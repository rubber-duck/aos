// Which floors belong together. Only for the floor that has the user's focus or
// pointer a dim line joins it with its owner and with the floors that it opened.
// The ground has no other lines at rest.
import { springs, strength } from "../web/language.mjs";
import type { Area } from "../world/world-manager";
import { light } from "./controls.tsx";
import { useDriven } from "./drive.tsx";
import type { Services } from "./types.ts";
import { partsOf, useWays, Way } from "./way.tsx";
import { spacing, wayHeads } from "./way-glass.ts";
import { measure, type Way as WayData } from "./ways.ts";

function OwnerLine({
  id,
  way,
  on,
  services,
}: {
  id: string;
  way: WayData;
  on: boolean;
  services: Services;
}) {
  const { up, whole } = measure(way);
  const level = useDriven(services, on ? strength.steady : 0, {
    ...springs.turn,
    from: 0,
  });
  return (
    <>
      <Way
        id={id}
        way={way}
        services={services}
        tint={light.glass}
        trail={light.you.map((n, i) => 0.35 * n + 0.65 * light.glass[i])}
        head={[wayHeads.none, 1, spacing]}
        run={[0, whole - up, 0, level.value]}
        lost={services.lost}
      />
      {level.drive(partsOf(id).map((part) => [part, "run.w"]))}
    </>
  );
}

/** `focus` has the addresses of the floors that the user is at. */
export function useOwnerLines({
  areas,
  focus,
  services,
}: {
  areas: readonly Area[];
  focus: readonly (string | undefined)[];
  services: Services;
}) {
  const wayTo = useWays(areas);
  const byAddress = new Map<string | null, Area>(
    areas.map((a) => [a.address, a]),
  );
  const lines = areas.flatMap((area) => {
    const owner = byAddress.get(area.connectTo);
    if (!owner) return [];
    const { x, z, width, depth } = area;
    // A floor that moves gets a new line.
    const at = [x, z, width, depth, owner.x, owner.z, owner.width, owner.depth];
    const key = `${area.id}-owner-${at.join("_")}`;
    const { way, n } = wayTo(key, { from: owner, to: area });
    const on =
      (focus.includes(area.address) || focus.includes(owner.address)) &&
      !area.held &&
      !owner.held;
    return { id: `${key}-${n}`, way, on };
  });
  return {
    grounds: lines.flatMap(({ id }) => partsOf(id)),
    elements: lines.map((line) => (
      <OwnerLine key={line.id} {...line} services={services} />
    )),
  };
}
