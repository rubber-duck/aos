import { Fragment } from "react";
import { Children, Entity, createRoot } from "@ipp/react";
import { Layout, Style } from "@ipp/react/gui";
import {
  WindowStack,
  WindowHeader,
  WindowSidebar,
  windowStackLayout,
} from "@ipp/react/gui-kit";
import { cyberGlassSkin, Icon, ink, Surface } from "./cyber-glass.jsx";
import { Board, placeOf, Sheet, SheetGlow } from "./board.jsx";
import { FadeParts } from "./fade.jsx";
import { createTouch } from "./motion.jsx";
import { createShaders } from "./materials.js";
import { WindowPane } from "./controls.jsx";

const names = ["pane", "beside"];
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

function Sidebar({ sidebar, top, icons }) {
  const { size, actions, horizontal, width, height } = sidebar;
  const glyph = Math.round(size * (horizontal ? 0.48 : 0.43));
  const offset = (size - glyph) / 2;
  const [red, green, blue] = ink.text;
  return (
    <WindowSidebar {...{ top, horizontal, width, height }} layer={4}>
      {actions.map(({ action, icon }) => (
        <Entity key={action} id={"command/" + action}>
          <Layout kind={0} width={size} height={size} />
          <Children>
            <Entity id={"symbol/" + action}>
              <Style
                x={offset}
                y={offset}
                red={red}
                green={green}
                blue={blue}
              />
              <Icon
                id={"symbol/" + action}
                name={icon}
                size={glyph}
                icons={icons}
              />
            </Entity>
          </Children>
        </Entity>
      ))}
    </WindowSidebar>
  );
}

/**
 * What a window does, at the end of its header: a few words, and the mark that
 * its floor has too.
 */
function statusParts({ status, id }, width, height) {
  if (!status) return [];
  const { label, state, seen } = status;
  const font = height * 0.42;
  const size = font * 0.8;
  const light = { attention: ink.amber, error: ink.error }[state] ?? ink.text;
  const x = width - font - Array.from(label).length * size * 0.54;
  const mark = font * 1.3;
  return [
    {
      ...{ x, y: (height - size * 1.15) / 2, label, size, layer: 4 },
      color: state && !seen ? light : ink.neutral,
    },
    ...(state
      ? [
          {
            ...{ finish: "mark", state, seen, key: "status/" + id, layer: 4 },
            x: x - mark - font * 0.4,
            y: (height - mark * 0.4) / 2,
            width: mark,
            height: mark * 0.4,
          },
        ]
      : []),
  ];
}

// Only publish controls belonging to exposed headers and the front body.
// Project the entire plane as an occluder, even where it has no controls.
function projected(slot, layout, range) {
  const {
    x,
    y,
    z,
    width,
    height,
    unitsPerMetre: units,
    window,
    depth,
    headerHeight,
  } = slot;
  const controls = [];
  if (layout.stack) {
    const { id, action, title, status } = window;
    controls.push({
      action: depth ? action : "front:" + id,
      x: 0,
      y: 0,
      width: width * units,
      height: headerHeight,
      tip: [title, status?.label].filter(Boolean).join(" · "),
      ...(range.max && {
        scroll: {
          id: layout.stack.scrollId,
          max: range.max,
          position: range.position,
          step: headerHeight,
          click: depth > 0,
        },
      }),
    });
  }
  if (!depth) controls.push(...layout.controls);
  return {
    x,
    y,
    z,
    width,
    height,
    units,
    controls,
    // What the front page means, for the Shell's text view.
    ...(!depth && layout.elements && { elements: layout.elements }),
  };
}

// Another `page` in the same window fades in. The surface that every page
// stands on stays.
function paged({ parts, page }) {
  if (page === undefined) return parts;
  return parts.map((part) =>
    part.finish === "page" || part.group
      ? part
      : { ...part, group: "page:" + page },
  );
}

// The app authors each canvas inside its own world. Only placement and
// hit regions cross the actor boundary. The root grid never sees the paint.
export async function createWindow(
  host,
  world,
  contract,
  font,
  reduced,
  icons,
  {
    x = 1,
    floor = 0,
    // A window hovers above the tiles, clear of the highest one.
    y: floorY = floor + 0.25,
    z = 2,
    width = 8,
    /** Between panes that stand side by side. */
    gap = 1,
    units = 60,
    depthStep = 0.25,
    sideStep = 0.25,
  } = {},
) {
  const root = createRoot(world, { host, contract });
  const services = {
    ...{ contract, world, reduced },
    shaders: await createShaders(world, contract, ["rest"]),
  };
  const skin = cyberGlassSkin(contract);
  const arrival = { contract, world, reduced };
  // Each window has its own, by the pane and the window's name.
  const touches = new Map();
  let shown = [];
  /** The panes of a group and its links, see `board`. */
  let group;
  function touchOf(name) {
    if (!touches.has(name)) touches.set(name, createTouch());
    return touches.get(name);
  }
  /** The controls called `action`: on front pages, or a header behind them. */
  function find(action) {
    return shown.flatMap(({ id, layout }) => {
      const { stack, controls } = layout;
      const front = stack?.front ?? "page";
      const behind = (stack?.windows ?? []).filter(
        (w) => w.action === action && w.id !== front,
      );
      return [
        ...controls
          .filter((c) => c.action === action)
          .map((at) => ({ name: `${id}/${front}`, at })),
        ...behind.map((w) => ({
          name: `${id}/${w.id}`,
          at: {
            action,
            x: 0,
            y: 0,
            width: widthOf(layout) * units,
            height: stack.headerHeight ?? 1,
          },
        })),
      ];
    });
  }
  /**
   * A pane can have a width of its own, in cells. It is not called `width`,
   * because the surface that an application draws has that, in canvas units.
   */
  function widthOf({ cells }) {
    return cells ?? width;
  }
  /** With `inside` the page is drawn below and on the right of its own place. */
  function place(layout, x, id, y = floorY, inside = false) {
    const { height, stack } = layout;
    const width = widthOf(layout);
    const bounds = { x, y, z, width, height, unitsPerMetre: units };
    const at = inside ? [0, -height, 0] : [x, y, z];
    const range = windowStackLayout({
      ...bounds,
      ...{ x: at[0], y: at[1], z: at[2] },
      depthStep,
      sideStep,
      windows: stack?.windows ?? [{ id: "page" }],
      front: stack?.front ?? "page",
      headerHeight: stack?.headerHeight ?? 1,
      behind: stack?.behind ?? 0,
      position: stack?.position ?? 0,
    });
    const trim = id + "-trim";
    const parent = inside ? placeOf(id) : undefined;
    const content = ({ depth, window, headerHeight }) => {
      const parts = depth
        ? [
            {
              x: 0,
              y: 0,
              width: width * units,
              height: height * units,
              color: ink.page,
              finish: "page",
              layer: 0,
            },
          ]
        : paged(layout);
      const limit = headerHeight >= 56 ? 19 : Math.round(1368 / headerHeight);
      const title = Array.from(window.title ?? "");
      const rule = {
        x: 0,
        y: headerHeight - 1,
        width: width * units,
        height: 1,
        color: ink.line,
        layer: 2,
      };
      const header = {
        x: 2,
        y: 2,
        width: width * units - 4,
        height: headerHeight - 3,
        finish: "header",
        layer: 1,
      };
      return (
        <Surface
          {...{ skin, contract, font, reduced, icons, world }}
          touch={touchOf(`${id}/${window.id}`)}
          fontSize={stack ? headerHeight * 0.42 : 17}
          parts={
            stack
              ? [
                  ...parts,
                  header,
                  rule,
                  ...statusParts(window, width * units, headerHeight),
                ]
              : parts
          }
          flow={depth ? undefined : layout.flow}
        >
          {stack && (
            <WindowHeader
              title={
                title.length > limit
                  ? title.slice(0, limit - 3).join("") + "..."
                  : window.title
              }
              width={width * units}
              height={headerHeight}
              layer={4}
            />
          )}
          {!depth && stack?.sidebar && (
            <Sidebar sidebar={stack.sidebar} top={headerHeight} icons={icons} />
          )}
        </Surface>
      );
    };
    const node = (
      <>
        {!layout.bare && (
          <FadeParts {...arrival} id={trim} targets={[trim]}>
            {(appear) => {
              const same = { id: trim, width, height, services, appear };
              return inside ? (
                <SheetGlow {...same} parent={parent} />
              ) : (
                <WindowPane {...same} at={at} />
              );
            }}
          </FadeParts>
        )}
        {inside ? (
          <Sheet
            {...{ id, width, height, units }}
            parent={parent}
            create={scope}
          >
            {content(range.slots[0])}
          </Sheet>
        ) : (
          <WindowStack id={id} create={scope} slots={range.slots}>
            {content}
          </WindowStack>
        )}
      </>
    );
    return {
      node,
      position: range.position,
      planes: range.slots.map((slot) => ({
        ...projected(slot, layout, range),
        ...(inside && {
          ...{ x, y, z, units: units / group.scale },
          ...{ width: width * group.scale, height: height * group.scale },
        }),
      })),
    };
  }
  async function show() {
    for (const { id, layout } of shown)
      touches
        .get(`${id}/${layout.stack?.front ?? "page"}`)
        ?.keep(layout.controls);
    const here = new Set(
      shown.flatMap(({ id, layout }) =>
        (layout.stack?.windows ?? [{ id: "page" }]).map((w) => `${id}/${w.id}`),
      ),
    );
    let left = x;
    const placed = shown.map(({ id, layout }) => {
      if (layout.at) {
        // Where it comes to rest, which is where the pointer meets it.
        const { at, height, stays } = layout;
        const { scale } = group;
        const shift = stays ? { x: 0, y: 0 } : group.shift;
        const left = x + (at.x + shift.x) * scale;
        const down = group.height - at.y - shift.y - height;
        return {
          ...{ id, at, stays },
          ...place(layout, left, id, floorY + down * scale, true),
        };
      }
      if (layout.from !== undefined) left = x + layout.from;
      const pane = place(layout, left, id);
      left += widthOf(layout) + gap;
      return { id, ...pane };
    });
    await root.render(
      <>
        {placed.map(
          ({ id, at, node }) => !at && <Fragment key={id}>{node}</Fragment>,
        )}
        {group && (
          <Board
            key="board"
            at={[x, floorY + group.height * group.scale, z]}
            scale={group.scale}
            shift={group.shift}
            links={group.links}
            panes={placed.filter(({ at }) => at)}
            services={services}
          />
        )}
      </>,
    );
    for (const [name, touch] of touches) {
      if (here.has(name)) continue;
      touch.close();
      touches.delete(name);
    }
    return {
      position: placed[0]?.position,
      planes: placed.flatMap(({ planes }) => planes),
    };
  }
  return {
    /**
     * Show that the control `action` is under the pointer or `pressed`. With
     * no action, nothing is. `nth` tells controls with the same action apart.
     * This draws no page again.
     */
    touch({ action, nth = 0, pressed } = {}) {
      const { name, at } = (action && find(action)[nth]) || {};
      if (name) touchOf(name).set(at, pressed === true);
      for (const [other, touch] of touches)
        if (other !== name) touch.set(undefined);
    },
    /**
     * The panes from left to right. Those that are not there are left out. One
     * that says its `id` and its place `from` the first, in cells, stays as it
     * is while others come and go.
     */
    async render(...panes) {
      group = undefined;
      shown = panes.filter(Boolean).map((layout, i) => ({
        id: layout.id ?? names[i] ?? `beside-${i}`,
        layout,
      }));
      return show();
    },
    /**
     * One pane that stays, and a group of others. Each of them has an `id` and
     * `at`, the place of its left upper corner in the group. One that is `bare`
     * has no glow, for things that stand on it by themselves. The group is `height`
     * above the floor and moves by its `shift`, all in cells with Y down. Its
     * `links` have an `id` and a `path` of [x, y] between the panes, and can be
     * `dotted` or `lit`.
     */
    async board({ stays, panes, scale = 1, ...rest }) {
      services.shaders.link ??= (
        await createShaders(world, contract, ["link"])
      ).link;
      group = { ...rest, scale };
      const still = { at: { x: 0, y: 0 }, stays: true };
      shown = [...(stays ? [{ ...stays, ...still }] : []), ...panes].map(
        (layout) => ({ id: layout.id, layout }),
      );
      return show();
    },
    /** Take it off the World. After `close` alone it would stay there. */
    clear: () => root.clear(),
    close() {
      for (const touch of touches.values()) touch.close();
      return root.unmount();
    },
  };
}
