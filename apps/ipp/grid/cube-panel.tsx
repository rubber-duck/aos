// What the assistant asks or shows. Its front slice slides out to the side and
// closes to one wide page. The rest of the cube goes on with what it does.
import { useEffect, useState } from "react";
import { WindowStack, windowStackLayout } from "@ipp/react/gui-kit";
import { palette } from "../web/cyber-glass.mjs";
import { cyberGlassSkin, ink, Surface } from "./cyber-glass.tsx";
import { WindowPane } from "./controls.tsx";
import type { Part } from "./parts.ts";
import type { Role } from "./shade.ts";
import type { Services, Vec3 } from "./types.ts";

const scope = {
  temporary: true,
  selectedSystems: [
    "ipp.lifecycle-publisher",
    "ipp.animation",
    "ipp.asset-dependencies",
    "ipp.hierarchy",
    "ipp.gui",
    "ipp.gui-layout",
    "ipp.canvas",
  ],
};
/** How many units a cell has. */
export const units = 60;
/** How long the pieces need to get to their places, in seconds. */
const openSeconds = 0.6;

/** A color by its name, or as it is. */
const paintOf = (color: Part["color"] = palette.text) =>
  typeof color === "string" && Object.hasOwn(ink, color)
    ? ink[color as keyof typeof ink]
    : color;

/** What is on the page. Its size is in cells, and its parts are in `units`. */
export type Page = { id: string; width: number; height: number; parts: Part[] };
export type PanelServices = Services & { font: string; icons?: string };

export function Panel({
  panel,
  role,
  at,
  services,
}: {
  panel?: Page;
  role?: Role;
  at: Vec3;
  services: PanelServices;
}) {
  const { contract, reduced } = services;
  const [skin] = useState(() => cyberGlassSkin(contract));
  const [open, setOpen] = useState(false);
  const there = Boolean(panel);
  useEffect(() => {
    const timer = setTimeout(
      () => setOpen(there),
      there && !reduced ? 1000 * openSeconds : 0,
    );
    return () => clearTimeout(timer);
  }, [there, reduced]);
  if (!panel || !open) return null;
  const { width, height, parts, id } = panel;
  const [x, y, z] = at;
  const { slots } = windowStackLayout({
    ...{ x, y, z, width, height, unitsPerMetre: units },
    ...{ depthStep: 0.25, sideStep: 0.25, behind: 0, position: 0 },
    windows: [{ id: "page" }],
    front: "page",
    headerHeight: 1,
  });
  const page: Part = {
    ...{ x: 0, y: 0, width: width * units, height: height * units, layer: 0 },
    ...{ color: ink.page, finish: "page" },
  };
  return (
    <>
      <WindowPane
        id="cube-panel-trim"
        {...{ at, width, height, role, services }}
        appear={1}
      />
      <WindowStack id="cube-panel" create={scope} slots={slots}>
        {() => (
          <Surface
            {...{ skin, contract, reduced }}
            font={services.font}
            icons={services.icons}
            parts={[
              page,
              ...parts.map((part) => ({
                layer: 3,
                ...part,
                color: paintOf(part.color),
                group: `page:${id}`,
              })),
            ]}
          />
        )}
      </WindowStack>
    </>
  );
}
