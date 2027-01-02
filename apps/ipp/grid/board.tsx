// Panes that stand beside each other in one group, with links between them. The
// group moves as one and each pane has its own place in it. IPP's clock moves
// both, see drive.tsx.
//
// The links are those of a graph, see link-mesh.ts and link-glass.ts. There they
// lie on the floor, and here the same mesh stands upright behind the panes.
import { Fragment, type ReactNode, useMemo, useState } from "react";
import {
  Asset,
  CanvasWorld,
  type CanvasWorldProps,
  Entity,
  EntityLink,
  FlatSurface,
  Transform,
} from "@ipp/react";
import { springs } from "../web/language.mjs";
import {
  BlockAsset,
  cold,
  Glass,
  light,
  type Parameters,
  type Shape,
} from "./controls.tsx";
import { DriveAssets, useDriven } from "./drive.tsx";
import { type Arrival, FadeParts } from "./fade.tsx";
import { linkMeshes, type Wire } from "./link-mesh.ts";
import { restKinds } from "./rest-glass.ts";
import type { Services, Vec2, Vec3 } from "./types.ts";

type Point = { x: number; y: number };
/** A page in the group, whose `node` has the place `placeOf(id)` as a parent. */
type Pane = { id: string; at: Point; stays?: boolean; node: ReactNode };
type BoardLink = {
  id: string;
  path: Vec2[];
  dotted: boolean;
  /** It belongs to what the user is in. */
  lit?: boolean;
  /** Who has laid it. Only an "agent" has a light of its own. */
  by?: string;
};
type BoardServices = Services & Pick<Arrival, "world">;

/** One unit of a graph, in cells. Its lines are made for tiles, and here they
 * stand among letters. */
const unit = 0.36;
/** How long it takes to lay a link, in seconds. */
const lays = 0.45;
const identity = (bytes: Uint8Array<ArrayBuffer>) => bytes;
const upright = { qx: Math.SQRT1_2, qw: Math.SQRT1_2 };

/** Something at `x` and `y` of its `parent`, which goes on from where it is to a
 * new place. What belongs to it has it as a parent. */
function Placed({
  id,
  parent,
  x,
  y,
  z = 0,
  scale = 1,
  services,
}: Point & {
  id: string;
  parent?: string;
  z?: number;
  scale?: number;
  services: Services;
}) {
  const across = useDriven(services, x, springs.turn);
  const up = useDriven(services, y, springs.turn);
  const drives = [
    across.drive([[id, "Transform.x"]]),
    up.drive([[id, "Transform.y"]]),
  ].filter(Boolean);
  return (
    <>
      <Entity id={id}>
        {parent && <EntityLink parent={parent} />}
        <Transform
          {...{ x: across.value, y: up.value, z }}
          {...{ sx: scale, sy: scale, sz: scale }}
        />
      </Entity>
      {drives.length > 0 && <Entity id={`${id} springs`}>{drives}</Entity>}
    </>
  );
}
/** A page on the place called `parent`, below and on the right of it. */
export function Sheet({
  id,
  parent,
  width,
  height,
  units,
  create,
  children,
}: Pick<CanvasWorldProps, "create" | "children"> & {
  id: string;
  parent: string;
  width: number;
  height: number;
  /** Of the page, in one cell. */
  units: number;
}) {
  const presentation = useMemo(() => ({ anchor: id }), [id]);
  return (
    <>
      <Entity id={id}>
        <EntityLink parent={parent} />
        <Transform x={width / 2} y={-height / 2} />
        <FlatSurface width={width} height={height} />
      </Entity>
      <CanvasWorld
        create={create}
        extent={[width * units, height * units]}
        unitsPerMetre={units}
        presentation={presentation}
      >
        {children}
      </CanvasWorld>
    </>
  );
}
const frame: Shape = {
  shape: "pane",
  bounds: { at: [0, 0, 0], size: [1, 1, 0] },
};
/**
 * The glow around a page. The grid makes meshes in whole cells, but a page can
 * have any size, so all of them scale one mesh.
 */
export const SheetGlow = ({
  width,
  height,
  ...props
}: {
  id: string;
  parent?: string;
  width: number;
  height: number;
  services: Pick<Services, "shaders">;
} & Parameters) => (
  <Glass
    {...props}
    tint={cold}
    glass="rest"
    kind={restKinds.halo}
    mesh="sheet-glow"
    dimensions={[width, height, 0]}
    place={{ x: width / 2, y: -height / 2, sx: width, sy: height }}
  />
);
export const placeOf = (id: string) => `${id}-place`;

/** A link that has a mesh. */
type Drawn = Wire & { data: NonNullable<Wire["data"]> };
const isDrawn = (wire?: Wire): wire is Drawn => !!wire?.data;
/** `lit` belongs to what the user is in, and then the others are `dim`. */
function Link({
  id,
  wire,
  lit,
  dim,
  by,
  services,
}: Pick<BoardLink, "by"> & {
  id: string;
  wire: Drawn;
  lit: boolean;
  dim: boolean;
  services: BoardServices;
}) {
  const { reduced } = services;
  const chosen = useDriven(services, lit ? 1 : 0, springs.turn);
  const back = useDriven(services, dim ? 1 : 0, springs.turn);
  const [laid] = useState(wire.length);
  const mesh = `${id} mesh`;
  const drives = [
    chosen.drive([[id, "lights.y"]]),
    back.drive([[id, "lights.w"]]),
  ].filter(Boolean);
  return (
    <>
      <Asset id={mesh} data={wire.data} encode={identity} kind={1} />
      <FadeParts {...services} id={id} targets={[id]}>
        {(appear) => (
          <Glass
            id={id}
            parent="board-links"
            services={services}
            glass="link"
            mesh={mesh}
            appear={appear}
            dimensions={[wire.length, reduced ? 0 : lays, 0]}
            // Its clip is about the moment when it came.
            home={[1, 0, 0]}
            arrivalTimes={[
              reduced ? 0 : (2 * lays * wire.length) / laid,
              0,
              0,
              0,
            ]}
            // White says that an agent has laid it.
            arrivalLight={by === "agent" ? light.agent : [0, 0, 0]}
            lights={[0, chosen.value, 0, back.value]}
          />
        )}
      </FadeParts>
      {drives.length > 0 && <Entity id={`${id} springs`}>{drives}</Entity>}
    </>
  );
}

/**
 * `at` is the left upper corner of the group in the World, in cells, and `shift`
 * how far the group has moved from there. Panes and the paths of links count from
 * it, with Y down, in cells that are `scale` of one in the World. A pane that
 * `stays` does not move with the group.
 */
export function Board({
  at,
  scale,
  shift,
  panes,
  links,
  services,
}: {
  at: Vec3;
  scale: number;
  shift: Point;
  panes: Pane[];
  links: BoardLink[];
  services: BoardServices;
}) {
  const [x, y, z] = at;
  const [made] = useState(() => new Map<string, Wire>());
  const paths = JSON.stringify(
    links.map(({ id, path, dotted }) => [id, path, dotted]),
  );
  const wires = useMemo(
    () =>
      linkMeshes(
        {
          bundled: true,
          blocks: [],
          links: links.map(({ id, path, dotted }) => ({
            ...{ id, dotted, arrow: "end" },
            path: path.map(([x, y]) => [x / unit, 0, y / unit]),
          })),
        },
        made,
      ),
    [paths],
  );
  const drawn = links.flatMap((link) => {
    const wire = wires.get(link.id);
    return isDrawn(wire) ? [{ ...link, wire }] : [];
  });
  const some = drawn.some(({ lit }) => lit);
  return (
    <>
      {!services.reduced && <DriveAssets contract={services.contract} />}
      <BlockAsset id="sheet-glow" shape={frame} glass="rest" />
      <Placed
        id="board"
        x={x + shift.x * scale}
        y={y - shift.y * scale}
        z={z}
        scale={scale}
        services={services}
      />
      {/* A little in front, so that the group passes behind it. */}
      <Entity id="board-still">
        <Transform
          {...{ x, y, z: z + 0.05, sx: scale, sy: scale, sz: scale }}
        />
      </Entity>
      {panes.map(({ id, at, stays, node }) => (
        <Fragment key={id}>
          <Placed
            id={placeOf(id)}
            parent={stays ? "board-still" : "board"}
            x={at.x}
            y={-at.y}
            services={services}
          />
          {node}
        </Fragment>
      ))}
      {/* Behind the panes, so that a link never covers text. */}
      <Entity id="board-links">
        <EntityLink parent="board" />
        <Transform z={-0.06} {...upright} sx={unit} sy={unit} sz={unit} />
      </Entity>
      {drawn.map(({ id, wire, lit, by }) => (
        <Link
          key={id}
          id={`link/${id}`}
          wire={wire}
          lit={!!lit}
          dim={some && !lit}
          by={by}
          services={services}
        />
      ))}
    </>
  );
}
