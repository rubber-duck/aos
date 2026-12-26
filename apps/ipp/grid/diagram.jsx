// Draws the graphs of an application on its floor. @ipp/graph says what stands
// where, in units of the floor's own lattice. All of the look is here.
import { useMemo, useState } from "react";
import {
  Animation,
  AnimationAsset,
  Asset,
  assetRef,
  CanvasWorld,
  createRoot,
  CustomMaterial,
  Entity,
  FlatSurface,
  MeshInstance,
  Transform,
} from "@ipp/react";
import { Style, Text } from "@ipp/react/gui";
import { blockLip, cornerRadius, tileSize } from "../web/ground.mjs";
import { CarryAsset, Spring } from "./carry.jsx";
import { ink } from "./cyber-glass.jsx";
import {
  delays,
  forms,
  fragment,
  graphSeconds,
  parameters,
  vertex,
} from "./diagram-glass.js";
import { blockMesh, linkMeshes, stepMesh, symbolMesh } from "./diagram-mesh.js";
import { FadeIn, FadeParts } from "./fade.jsx";
import { idleSeconds } from "./glass.js";
import { labelScope, ramp } from "./scene.jsx";

const identity = (bytes) => bytes;
const advance = 0.54;
const none = [0, 0, 0];

function Mesh({ id, data }) {
  return <Asset id={id} data={data} encode={identity} kind={1} />;
}

// Every part holds two lights, and one spring for all of them fades from one to
// the other. A change sets the light that does not show and turns to it.
const turning = { frequency: 2.6, damping: 1 };
function useLights(parts) {
  const next = Object.fromEntries(parts.map(({ id, lit = 0 }) => [id, lit]));
  const key = JSON.stringify(next);
  const [lights, setLights] = useState({ key, side: 0, sides: [next, next] });
  if (key !== lights.key) {
    const side = 1 - lights.side;
    const sides = lights.sides.with(side, next);
    setLights({ key, side, sides });
  }
  return lights;
}

// All names on one upright plane share a canvas.
const density = 64;
function Names({ id, z, labels, view, font, arrival }) {
  const { step, corner } = view;
  const boxes = labels.map(({ text, at: [x, y], size }) => ({
    left: x,
    right: x + Array.from(text).length * size * advance,
    low: y - 0.7 * size,
    high: y + 0.7 * size,
  }));
  const left = Math.min(...boxes.map((b) => b.left)),
    right = Math.max(...boxes.map((b) => b.right)),
    low = Math.min(...boxes.map((b) => b.low)),
    high = Math.max(...boxes.map((b) => b.high));
  const [width, height] = [right - left, high - low];
  const presentation = useMemo(() => ({ anchor: id }), [id]);
  return (
    <>
      <Entity id={id}>
        <Transform
          x={corner[0] + (step * (left + right)) / 2}
          y={corner[1] + (step * (low + high)) / 2}
          z={corner[2] + step * z}
        />
        <FlatSurface width={width * step} height={height * step} />
      </Entity>
      <CanvasWorld
        create={labelScope}
        extent={[Math.ceil(width * density), Math.ceil(height * density)]}
        unitsPerMetre={density / step}
        presentation={presentation}
      >
        <FadeIn {...arrival}>
          {labels.map(({ text, at: [x, y], size, tone }, i) => {
            const [red, green, blue] = ink[tone];
            return (
              <Entity key={i} id={"name-" + i}>
                <Style
                  x={(x - left) * density}
                  y={(high - y - 0.57 * size) * density}
                  red={red}
                  green={green}
                  blue={blue}
                />
                <Text source={font} text={text} font_size={size * density} />
              </Entity>
            );
          })}
        </FadeIn>
      </CanvasWorld>
    </>
  );
}

function planes(labels) {
  const found = new Map();
  for (const label of labels) {
    const z = label.at[2];
    found.set(z, [...(found.get(z) ?? []), label]);
  }
  return [...found].sort(([a], [b]) => a - b);
}

// A graph builds up once. What a later change adds to it is there at once.
function Diagram({ view, shader, font, arrival, idle }) {
  const { id, step, corner, size, slabs, blocks, links, labels } = view;
  const { reduced } = arrival;
  const prefix = `graph/${id}/`;
  const { all, names } = graphSeconds(size);
  const steps = useMemo(
    () => stepMesh(view),
    // Only what the steps are made of, so that a chosen node costs nothing.
    [JSON.stringify([size, slabs, blocks.map((b) => [b.at, b.size])])],
  );
  const wires = useMemo(
    () => linkMeshes(view),
    [
      JSON.stringify([
        view.bundled,
        blocks.map((b) => [b.id, b.at, b.size, b.shape]),
        links.map((l) => [l.id, l.nodes, l.path, l.arrow, l.dotted]),
      ]),
    ],
  );
  const shapes = new Map(blocks.map((b) => [`${b.shape}-${b.size}`, b]));
  const symbols = new Map(
    blocks.flatMap(({ symbol }) => (symbol ? [[symbol.name, symbol]] : [])),
  );
  const parts = [
    ...steps.map((_, i) => ({
      id: `${prefix}steps-${i}`,
      mesh: `${prefix}steps-${i}-mesh`,
      form: forms.steps,
      at: [0, 0, 0],
    })),
    ...blocks.flatMap((b) => {
      const place = [b.at[0] + b.size[0] / 2, b.at[2] + 0.5];
      const part = {
        id: `${prefix}node ${b.id}`,
        mesh: `${prefix}${b.shape}-${b.size}`,
        form: forms.block,
        at: b.at,
        place,
        lit: b.lit,
        attention: b.attention ? 1 : 0,
        size: [
          b.size[0] - (1 - tileSize),
          b.size[1] - blockLip,
          b.emphasis === "high" ? 1 : b.emphasis === "low" ? -1 : 0,
        ],
        line: cornerRadius(b.shape, b.size[1] - blockLip),
      };
      if (!b.symbol) return [part];
      const { name, at } = b.symbol;
      return [
        part,
        {
          ...part,
          id: `${prefix}symbol ${b.id}`,
          mesh: `${prefix}symbol-${name}`,
          form: forms.symbol,
          at,
        },
      ];
    }),
    ...links.flatMap((l, i) => {
      const { data, length } = wires.get(l.id);
      return data
        ? [
            {
              id: prefix + l.id,
              mesh: `${prefix}${l.id} mesh`,
              form: forms.link,
              at: [0, 0, 0],
              place: [l.path[0][0], l.path[0][2]],
              lit: l.lit,
              size: [length, 0, 0],
              // Packets on odd lines run forwards.
              line: 2 * i + 1,
            },
          ]
        : [];
    }),
  ];
  const { side, sides } = useLights(parts);
  const [turned, setTurned] = useState(false);
  if (side && !turned) setTurned(true);
  const [first] = useState(() => new Set(parts.map((p) => p.id)));
  for (const name of first)
    if (!parts.some((p) => p.id === name)) first.delete(name);
  const [planesAtFirst] = useState(
    () => new Set(planes(labels).map(([z]) => z)),
  );
  return (
    <>
      {steps.map((data, i) => (
        <Mesh key={i} id={`${prefix}steps-${i}-mesh`} data={data} />
      ))}
      {[...shapes].map(([name, b]) => (
        <Block key={name} {...b} id={prefix + name} />
      ))}
      {[...symbols].map(([name, s]) => (
        <Sign key={name} {...s} id={`${prefix}symbol-${name}`} />
      ))}
      {links.map(
        ({ id: name }) =>
          wires.get(name).data && (
            <Mesh
              key={name}
              id={`${prefix}${name} mesh`}
              data={wires.get(name).data}
            />
          ),
      )}
      <FadeParts
        {...arrival}
        id={prefix}
        clocked
        seconds={all}
        targets={[...first]}
      >
        {(appear) =>
          parts.map(({ id, mesh, form, at, place, line = 0, ...part }) => (
            <Entity key={id} id={id}>
              <Transform
                x={corner[0] + step * at[0]}
                y={corner[1] + step * at[1]}
                z={corner[2] + step * at[2]}
                sx={step}
                sy={step}
                sz={step}
              />
              <MeshInstance source={assetRef(mesh)} />
              <CustomMaterial
                source={shader}
                alpha_mode={0}
                plan={[size[0], size[2], 0]}
                scale={step}
                size={part.size ?? none}
                place={
                  place
                    ? [
                        place[0] - size[0] / 2,
                        place[1] - size[2] / 2,
                        delays[form],
                      ]
                    : none
                }
                form={form}
                seconds={all}
                line={line}
                lights={
                  reduced
                    ? [part.lit ?? 0, 0, part.attention ?? 0]
                    : [
                        ...sides.map((lit) => lit[id] ?? part.lit ?? 0),
                        part.attention ?? 0,
                      ]
                }
                fade={0}
                idle={0}
                appear={first.has(id) ? appear : 1}
              />
            </Entity>
          ))
        }
      </FadeParts>
      {!reduced && turned && (
        <Spring
          from={0}
          to={side}
          {...turning}
          bindings={parts
            .filter((p) => p.form !== forms.steps)
            .map((p) => [p.id, "fade"])}
        />
      )}
      {!reduced && (
        <Animation
          source={assetRef(idle)}
          autoPlay
          looping
          bindings={parts
            .filter((p) => p.form === forms.steps || p.form === forms.link)
            .map((p) => ({ target: p.id, track: 0 }))}
        />
      )}
      {font &&
        planes(labels).map(([z, own]) => (
          <Names
            key={z}
            id={`${prefix}names-${z.toFixed(2)}`}
            z={z}
            labels={own}
            view={view}
            font={font}
            arrival={
              planesAtFirst.has(z)
                ? { ...arrival, after: names }
                : { reduced: true }
            }
          />
        ))}
    </>
  );
}
function Block({ id, shape, size: [w, h] }) {
  const data = useMemo(() => blockMesh(shape, w, h), [shape, w, h]);
  return <Mesh id={id} data={data} />;
}
function Sign({ id, name, strokes, size }) {
  const data = useMemo(() => symbolMesh(strokes, size), [name, size]);
  return <Mesh id={id} data={data} />;
}

export async function createDiagramScene(
  world,
  contract,
  host,
  reduced = false,
) {
  const definition = contract.encodeShaderDefinition({
    parameters,
    backends: { "glsl-es-300": { vertex, fragment } },
  });
  const shader = (await world.createAsset(13, definition.buffer)).source;
  const root = createRoot(world, { contract, host });
  const arrival = { contract, world, reduced };
  const clip = ramp(contract, "idle", idleSeconds);
  const idle = "graph-idle";
  return {
    render({ views, font }) {
      return root.render(
        <>
          {!reduced && <AnimationAsset id={idle} clip={clip} />}
          {!reduced && <CarryAsset contract={contract} />}
          {views.map((view) => (
            <Diagram
              key={view.id}
              view={view}
              shader={shader}
              font={font}
              arrival={arrival}
              idle={idle}
            />
          ))}
        </>,
      );
    },
    close: () => root.unmount(),
  };
}
