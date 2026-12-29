// Which floors belong together. Only for the floor that has the user's focus or
// pointer a dim line joins it with its owner and with the floors that it opened.
// The ground has no other lines at rest.
import { springs, strength } from "../web/language.mjs";
import { light } from "./controls.jsx";
import { useDriven } from "./drive.jsx";
import { partsOf, useWays, Way } from "./way.jsx";
import { spacing, wayHeads } from "./way-glass.js";
import { measure } from "./ways.js";

function OwnerLine({ id, way, on, services }) {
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
export function useOwnerLines({ areas, focus, services }) {
  const wayTo = useWays(areas);
  const byAddress = new Map(areas.map((a) => [a.address, a]));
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
