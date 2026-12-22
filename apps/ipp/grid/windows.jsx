import { Children, Entity, createRoot } from "@ipp/react";
import { Layout, Style, Text } from "@ipp/react/gui";
import {
  WindowStack,
  WindowHeader,
  WindowSidebar,
  windowStackLayout,
} from "@ipp/react/gui-kit";
import { cyberGlassSkin, ink, Surface } from "./cyber-glass.jsx";
import { glassProgram } from "./scene.jsx";
import { WindowPane } from "./controls.jsx";
import { symbols } from "./symbols.js";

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
  const glyph = horizontal ? 27 : 19;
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
              <Text source={icons} text={symbols[icon]} font_size={glyph} />
            </Entity>
          </Children>
        </Entity>
      ))}
    </WindowSidebar>
  );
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
    y = 0,
    z = 2,
    width = 8,
    units = 60,
    depthStep = 0.25,
    sideStep = 0.25,
  } = {},
) {
  const root = createRoot(world, { host, contract });
  const shader = await glassProgram(world, contract);
  const skin = cyberGlassSkin(contract);
  function place(layout, x, id) {
    const { height, stack } = layout;
    const bounds = { x, y, z, width, height, unitsPerMetre: units };
    const range = windowStackLayout({
      ...bounds,
      depthStep,
      sideStep,
      windows: stack?.windows ?? [{ id: "page" }],
      front: stack?.front ?? "page",
      headerHeight: stack?.headerHeight ?? 1,
      behind: stack?.behind ?? 0,
      position: stack?.position ?? 0,
    });
    const node = (
      <>
        <WindowPane
          id={id + "-trim"}
          at={[x, y, z]}
          width={width}
          height={height}
          shader={shader}
        />
        <WindowStack id={id} create={scope} slots={range.slots}>
          {({ depth, window, headerHeight }) => {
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
              : layout.parts;
            const limit = headerHeight >= 56 ? 19 : 38;
            const title = Array.from(window.title ?? "");
            const rule = {
              x: 0,
              y: headerHeight - 1,
              width: width * units,
              height: 1,
              color: depth ? ink.line : ink.accent,
              alpha: depth ? 1 : 0.55,
              layer: 2,
            };
            return (
              <Surface
                {...{ skin, contract, font, reduced, icons }}
                fontSize={stack ? headerHeight * 0.42 : 17}
                parts={stack ? [...parts, rule] : parts}
              >
                {stack && (
                  <WindowHeader
                    title={
                      title.length > limit
                        ? title.slice(0, limit - 3).join("") + "..."
                        : window.title
                    }
                    status={window.status}
                    width={width * units}
                    height={headerHeight}
                    layer={4}
                  />
                )}
                {!depth && stack?.sidebar && (
                  <Sidebar
                    sidebar={stack.sidebar}
                    top={headerHeight}
                    icons={icons}
                  />
                )}
              </Surface>
            );
          }}
        </WindowStack>
      </>
    );
    return {
      node,
      position: range.position,
      planes: range.slots.map((slot) => projected(slot, layout, range)),
    };
  }
  return {
    async render(layout, beside) {
      const first = place(layout, x, "pane");
      const second = beside && place(beside, x + width + 1, "beside");
      await root.render(
        <>
          {first.node}
          {second?.node}
        </>,
      );
      return {
        position: first.position,
        planes: [...first.planes, ...(second?.planes ?? [])],
      };
    },
    close: () => root.unmount(),
  };
}
