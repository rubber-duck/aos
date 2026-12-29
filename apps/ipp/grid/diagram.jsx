// Draws the graphs of an application on its floor. @ipp/graph says what stands
// where, in units of the floor's own lattice. All of the look is here: it is
// made of the matter and the light of the World, see materials.js, and moved by
// IPP's clock, see drive.jsx.
import { Fragment, useEffect, useMemo, useReducer, useState } from "react";
import {
  Asset,
  CanvasWorld,
  Children,
  createRoot,
  Entity,
  FlatSurface,
  Transform,
} from "@ipp/react";
import { Style, Text } from "@ipp/react/gui";
import { idleSeconds } from "../web/ground.mjs";
import { seconds, springs, strength } from "../web/language.mjs";
import { untilBuilt } from "./arrival.js";
import { Glass, light } from "./controls.jsx";
import { ink } from "./cyber-glass.jsx";
import { forms } from "./diagram-glass.js";
import { advance, inset, stepMeshes } from "./diagram-mesh.js";
import { createCast, partsOf, raised, written } from "./diagram-parts.js";
import { DriveAssets, Run, useDriven } from "./drive.jsx";
import { FadeIn } from "./fade.jsx";
import { apart, frameMesh, thin } from "./focus.js";
import { linkMeshes } from "./link-mesh.js";
import { createShaders, diagramMaterials } from "./materials.js";
import { labelScope } from "./scene.jsx";

const identity = (bytes) => bytes;
const dark = [0, 0, 0];

function Mesh({ id, data }) {
  return <Asset id={id} data={data} encode={identity} kind={1} />;
}

/** How long a spring needs at most until nothing of its motion shows. */
const restMs = 1500;
/** Stays true for as long as something still calms down. */
function useLonger(on) {
  const [longer, setLonger] = useState(on);
  if (on && !longer) setLonger(true);
  useEffect(() => {
    if (on) return;
    const timer = setTimeout(() => setLonger(false), restMs);
    return () => clearTimeout(timer);
  }, [on]);
  return on || longer;
}
/**
 * Like `useDriven`, for the many parts that hardly ever move: IPP only has a
 * spring for a number while that is not where it began.
 */
function useMoved(services, { to, ...spring }) {
  const { value, drive } = useDriven(services, to, spring);
  const away = to !== value;
  const [moves, setMoves] = useState(false);
  if (away && !moves) setMoves(true);
  useEffect(() => {
    if (away || !moves) return;
    const timer = setTimeout(() => setMoves(false), restMs);
    return () => clearTimeout(timer);
  }, [away, moves]);
  return { value, drive: (drives) => (away || moves) && drive(drives) };
}

// Its clip has ended if a part began so long ago that it stands, or if it only
// begins so late that it is not there.
const always = -4096;
const never = 4096;

// One part of a graph. What moves is authored with the value that it began
// with, and its springs take it from there.
function Part({ id, meshes, member, group, back, lost, services }) {
  const { part, late, base = 0, made } = member;
  const { kind, dimensions, line } = part;
  const numbers = Object.entries(part.numbers).map(([path, number]) => [
    path,
    useMoved(services, number),
  ]);
  const values = Object.fromEntries(
    numbers.map(([p, { value }]) => [p, value]),
  );
  const all = (name, axes) => Array.from(axes, (axis) => values[name + axis]);
  // Its arrival is about the place it had then.
  const [home] = useState(part.home);
  const own = {
    dimensions,
    home: [...home, group.ended ? (group.leaves ? never : always) : late],
    arrivalRoom: group.room,
    arrivalTimes: group.times,
    arrivalLight: made ? light.agent : dark,
    lost,
    // Where the clip begins that brings it or takes it away.
    appear: group.leaves ? 1 : 0,
    ...(kind === "step"
      ? { base, tile: part.tile, top: values.top }
      : {
          lights: [...all("lights.", "xyz"), back],
          states: all("states.", "xyzw"),
        }),
    ...(kind === "block" || kind === "sign"
      ? {
          kind: forms[kind],
          raise: values.raise,
          line,
          base: part.above,
          ...(part.figure && { figure: part.figure }),
        }
      : {}),
  };
  const [x = 0, y = 0, z = 0] = all("Transform.", "xyz");
  const targets = meshes.map((_, i) => (i ? `${id}/${i}` : id));
  return (
    <>
      {meshes.map((mesh, i) => (
        <Glass
          key={i}
          {...own}
          id={targets[i]}
          glass={kind === "link" ? "link" : "diagram"}
          mesh={mesh}
          place={{ x, y, z }}
          services={services}
        />
      ))}
      <Springs id={id}>
        {numbers.map(([path, { drive }]) =>
          drive(targets.map((target) => [target, path])),
        )}
      </Springs>
    </>
  );
}
/** The springs of a part that has any, beside it. */
function Springs({ id, children }) {
  const all = [children].flat().filter(Boolean);
  return all.length > 0 && <Entity id={`${id} springs`}>{all}</Entity>;
}

/** What the parts of a figure move by for as long as its node is in a state. */
function Clock({ id, on, targets, contract }) {
  if (!useLonger(on)) return null;
  return (
    <Run
      id={id}
      contract={contract}
      targets={targets}
      looping
      keys={{
        idle: [
          [0, 0],
          [idleSeconds, 1],
        ],
      }}
    />
  );
}
/** A mesh that several parts share. The name says all about its shape. */
function Shared({ id, make }) {
  const data = useMemo(make, [id]);
  return <Mesh id={id} data={data} />;
}

// All names on one upright plane share a canvas, with this many of its units in
// one of the graph.
const density = 64;
// They follow their block up and down, but always stay level.
function Name({ id, label, at: [x, y], raise, services }) {
  const { text, size, tone } = label;
  const [red, green, blue] = ink[tone];
  const { value, drive } = useMoved(services, {
    ...raise,
    to: -density * raise.to,
  });
  return (
    <>
      <Entity id={id}>
        <Style y={value} />
        <Children>
          <Entity id={`${id}-text`}>
            <Style {...{ x, y, red, green, blue }} />
            <Text
              source={services.font}
              text={text}
              font_size={size * density}
            />
          </Entity>
        </Children>
      </Entity>
      <Springs id={id}>{drive([[id, "CanvasStyle.y"]])}</Springs>
    </>
  );
}
const still = { to: 0, ...springs.turn };
function Names({ id, plane, raises, after, services }) {
  const { labels, left, high, width, tall } = plane;
  const presentation = useMemo(() => ({ anchor: id }), [id]);
  // Names that came together fade in together. One whose block has moved is
  // written anew when that is in its place.
  const [came] = useState(() => ({ groups: [], serial: 0 }));
  const wanted = new Map(labels.map((label) => [label.key, label]));
  for (const group of came.groups)
    group.keys = group.keys.filter((key) => wanted.delete(key));
  came.groups = came.groups.filter(({ keys }) => keys.length);
  if (wanted.size)
    came.groups.push({ id: ++came.serial, keys: [...wanted.keys()], after });
  const known = new Map(labels.map((label) => [label.key, label]));
  return (
    <CanvasWorld
      create={labelScope}
      extent={[Math.ceil(width * density), Math.ceil(tall * density)]}
      unitsPerMetre={density}
      presentation={presentation}
    >
      {!services.reduced && (
        <DriveAssets contract={services.contract} on="labels" />
      )}
      {came.groups.map((group) => (
        <FadeIn
          {...services}
          key={group.id}
          id={`names-${group.id}`}
          after={group.after}
        >
          {group.keys.map((key) => {
            const label = known.get(key);
            const [x, y] = label.at;
            return (
              <Name
                key={key}
                id={`name-${key}`}
                label={label}
                at={[
                  (x - left) * density,
                  (high - y - 0.57 * label.size) * density,
                ]}
                raise={raises.get(label.node) ?? still}
                services={services}
              />
            );
          })}
        </FadeIn>
      ))}
    </CanvasWorld>
  );
}

/** The names of a view by the plane that they are on, each with a key. */
function planesOf({ labels, blocks }) {
  const places = new Map(blocks.map((b) => [b.id, b.at]));
  // A name can have several lines.
  const lines = new Map();
  const line = ({ node }) => {
    lines.set(node, (lines.get(node) ?? 0) + 1);
    return lines.get(node);
  };
  const planes = Map.groupBy(
    labels.map((label) => ({
      ...label,
      // One on a block that stays can change in place.
      key:
        label.node === undefined
          ? `${label.text} ${label.at}`
          : `${label.node} ${places.get(label.node)} ${line(label)}`,
    })),
    (label) => label.at[2],
  );
  return [...planes]
    .sort(([a], [b]) => a - b)
    .map(([z, labels]) => {
      const boxes = labels.map(({ text, at: [x, y], size, node }) => {
        // With space for a block that rises or sinks.
        const half = (node === undefined ? 0.7 : 1.2) * size;
        const wide = Array.from(text).length * size * advance;
        return [x, x + wide, y - half, y + half];
      });
      const [left, right, low, high] = [0, 1, 2, 3].map((i) =>
        Math[i % 2 ? "max" : "min"](...boxes.map((b) => b[i])),
      );
      return { z, labels, left, high, width: right - left, tall: high - low };
    });
}

/** One graph. Without a `view` it goes, and calls `onGone` in the end. */
function Graph({ id, view, last, onGone, services }) {
  const { reduced, contract, world, font } = services;
  const prefix = `graph/${id}/`;
  const { step, corner, size } = last;
  const [cast] = useState(createCast);
  const [made] = useState(() => ({ steps: new Map(), links: new Map() }));
  const [, again] = useReducer((n) => n + 1, 0);
  // The pointer changes lights only. Its views share all else with the first.
  const steps = useMemo(() => stepMeshes(last, made.steps), [last.labels]);
  const wires = useMemo(() => linkMeshes(last, made.links), [last.labels]);
  const parts = view ? partsOf(view, steps, wires) : [];
  let groups = cast.update(parts, size);
  if (reduced) {
    for (const { key } of groups) cast.over(key);
    groups = cast.update(parts, size);
  }
  const gone = !view && !groups.length;
  useEffect(() => {
    if (gone) onGone();
  }, [gone]);
  const seen = [...(view?.blocks ?? []), ...(view?.links ?? [])];
  // Under the pointer the rest steps back only half as far.
  const back = useDriven(
    services,
    seen.some((p) => p.lit === 1) ? 1 : seen.some((p) => p.lit > 0) ? 0.5 : 0,
    springs.turn,
  );
  const lost = useMoved(services, { to: last.lost ? 1 : 0, ...springs.turn });
  const members = groups.flatMap((group) =>
    [...group.members.values()].map((member) => ({ member, group })),
  );
  const shared = new Map(
    members.flatMap(({ member: { part } }) =>
      part.shared ? [[part.shared, part.make]] : [],
    ),
  );
  const nameOf = (member) => prefix + member.id;
  const ids = (list) =>
    list.flatMap((m) =>
      (m.part.meshes ?? [0]).map((_, i) => nameOf(m) + (i ? `/${i}` : "")),
    );
  const all = members.map(({ member }) => member);
  const breathing = ids(all.filter((m) => m.part.kind === "step"));
  const lit = ids(all.filter((m) => m.part.kind !== "step"));
  const coming = groups.findLast((g) => !g.leaves && !g.ended);
  const planes = font && view ? planesOf(view) : [];
  const planeId = (z) => `${prefix}names-${z.toFixed(2)}`;
  const raises = new Map(view?.blocks.map((b) => [b.id, written(raised(b))]));
  return (
    <>
      {[...shared].map(([name, make]) => (
        <Shared key={name} id={prefix + name} make={make} />
      ))}
      {all.flatMap((m) =>
        (m.part.meshes ?? []).map((data, i) => (
          <Mesh
            key={`${m.id} ${i}`}
            id={`${nameOf(m)} mesh-${i}`}
            data={data}
          />
        )),
      )}
      <Entity id={`graph/${id}`}>
        <Transform
          x={corner[0]}
          y={corner[1]}
          z={corner[2]}
          sx={step}
          sy={step}
          sz={step}
        />
        <Children>
          {members.map(({ member, group }) => (
            <Part
              key={member.id}
              id={nameOf(member)}
              meshes={
                member.part.meshes?.map(
                  (_, i) => `${nameOf(member)} mesh-${i}`,
                ) ?? [prefix + member.part.shared]
              }
              member={member}
              group={group}
              back={back.value}
              lost={lost.value}
              services={services}
            />
          ))}
          {planes.map(({ z, left, high, width, tall }) => (
            <Entity key={z} id={planeId(z)}>
              <Transform x={left + width / 2} y={high - tall / 2} z={z} />
              <FlatSurface width={width} height={tall} />
            </Entity>
          ))}
        </Children>
      </Entity>
      {planes.map((plane) => (
        <Names
          key={plane.z}
          id={planeId(plane.z)}
          plane={plane}
          raises={raises}
          after={coming?.named ?? seconds.settle}
          services={services}
        />
      ))}
      {lit.length > 0 && back.drive(lit.map((part) => [part, "lights.w"]))}
      {lost.drive(ids(all).map((part) => [part, "lost"]))}
      {!reduced &&
        groups.map(
          (group) =>
            !group.settled && (
              <Run
                key={group.key}
                id={`${prefix}clip-${group.key}`}
                contract={contract}
                targets={ids([...group.members.values()])}
                delay={group.leaves ? 0 : untilBuilt(world)}
                keys={{
                  appear: group.leaves
                    ? [
                        [0, 1],
                        [group.seconds, 0],
                      ]
                    : [
                        [0, 0],
                        [group.seconds, 1],
                      ],
                }}
                onEnd={() => {
                  cast.ended(group.key);
                  again();
                }}
                onOver={() => {
                  cast.over(group.key);
                  again();
                }}
              />
            ),
        )}
      {!reduced &&
        all.map(
          (m) =>
            m.part.figure && (
              <Clock
                key={m.id}
                id={`${prefix}clock-${m.id}`}
                on={!!m.part.state}
                targets={ids([m])}
                contract={contract}
              />
            ),
        )}
      {!reduced && breathing.length > 0 && (
        <Run
          id={`${prefix}breath`}
          contract={contract}
          targets={breathing}
          looping
          keys={{
            idle: [
              [0, 0],
              [idleSeconds, 1],
            ],
          }}
        />
      )}
    </>
  );
}

/** The user's line around the block in focus. It runs to the next. */
function FocusLine({ to, shown, services }) {
  const { x, y, z, wide, deep, tile } = to;
  const place = [x, y, z].map((n) => useDriven(services, n, springs.turn));
  const size = [wide, deep].map((n) => useDriven(services, n, springs.turn));
  const level = useDriven(services, shown ? strength.steady + 0.1 : 0, {
    ...springs.turn,
    from: 0,
  });
  const id = "graph-focus";
  return (
    <>
      <Mesh id="graph-frame" data={useMemo(frameMesh, [])} />
      <Glass
        id={id}
        glass="frame"
        mesh="graph-frame"
        services={services}
        place={{ x: place[0].value, y: place[1].value, z: place[2].value }}
        tint={light.you}
        low={dark}
        high={[size[0].value, 0, size[1].value]}
        edge={[apart * tile, thin * tile]}
        shown={level.value}
      />
      {place.map((n, i) => (
        <Fragment key={i}>{n.drive([[id, `Transform.${"xyz"[i]}`]])}</Fragment>
      ))}
      {size.map((n, i) => (
        <Fragment key={i}>{n.drive([[id, `high.${"xz"[i]}`]])}</Fragment>
      ))}
      {level.drive([[id, "shown"]])}
    </>
  );
}
/** Where the line lies, in cells of the Area: on the tiles, like one around a floor. */
function focusOf(views) {
  for (const { focus, blocks, corner, step, tile = 1 } of views) {
    const block = blocks.find((b) => b.id === focus);
    if (!block) continue;
    const {
      at,
      size: [w, , d = 1],
    } = block;
    const [x, y, z] = [at[0] + inset, at[1], at[2] + inset].map(
      (n, i) => corner[i] + step * n,
    );
    const [wide, deep] = [w, d].map((n) => step * (n - 2 * inset));
    return { x, y: y + 0.01, z, wide, deep, tile: tile * step };
  }
}

function Graphs({ views, services }) {
  // One that is not there any more goes the way it came.
  const [known] = useState(() => new Map());
  const [, again] = useReducer((n) => n + 1, 0);
  for (const view of views) known.set(view.id, view);
  const now = focusOf(views);
  const [at, setAt] = useState(now);
  if (now && JSON.stringify(now) !== JSON.stringify(at)) setAt(now);
  return (
    <>
      {!services.reduced && <DriveAssets contract={services.contract} />}
      {[...known].map(([id, last]) => (
        <Graph
          key={id}
          id={id}
          view={views.find((v) => v.id === id)}
          last={last}
          services={services}
          onGone={() => {
            known.delete(id);
            again();
          }}
        />
      ))}
      {(now ?? at) && (
        <FocusLine to={now ?? at} shown={!!now} services={services} />
      )}
    </>
  );
}

export async function createDiagramScene(
  world,
  contract,
  host,
  reduced = false,
) {
  const shaders = await createShaders(world, contract, diagramMaterials);
  const root = createRoot(world, { contract, host });
  return {
    render: ({ views, font }) =>
      root.render(
        <Graphs
          views={views}
          services={{ contract, world, reduced, shaders, font }}
        />,
      ),
    close: () => root.unmount(),
  };
}
