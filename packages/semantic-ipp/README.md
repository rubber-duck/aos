# @aos/semantic-ipp

Draws the [semantic vocabulary](../semantic-vocabulary/README.md) with IPP. Each element is drawn, made pressable and described in one step, so what an assistant reads matches what is on screen. The [semantic panel](../../scripts/js/fixtures/semantic-panel/index.ts) is a complete application.

## In a window

```ts
import { drawElements } from "@aos/semantic-ipp";

const { elements, left } = drawElements(surface, area, [
  { type: "choice", id: "range", label: "Range", action: "range",
    options: [{ id: "hour", label: "Hour" }, { id: "day", label: "Day" }], selected: "hour" },
  { type: "item", id: "orders-db", label: "orders-db", kind: "database",
    status: "storage 92%", attention: true, action: "open:orders-db" },
  { type: "button", id: "clean", label: "Free up space", action: "clean" },
]);
const { planes } = await pane.render({ ...surface, elements, height });
```

`surface` holds the `parts` and `controls` arrays you already pass to the window, plus `ippGrid.ink`. Elements go from top to bottom in `area`. A press arrives as `app.press` with your `action`, and a choice adds the option, as in `range:day`. Elements that do not fit are neither drawn nor described, and `left` counts them.

Any element can have `emphasis` (`high` or `low`), `size`, `attention` and `disabled`. A group can `arrange` its elements as a `row` or a `grid`, and starts new rows where the space is narrow.

## As a 3D graph

```ts
const graph = graphElement({
  id: "pipeline",
  label: "Ingest pipeline",
  graph: `flowchart LR
    Gateway --> Parser --> Events[(events-db)]
    %% @layer stores "Stores": Events`,
  focus,
  origin: [10, 0, 0],
  size: [12, 6, 8],
});
await scene.render(font, [graph.view]);
// Return graph.node in surface.elements and scene.volumes in surface.volumes.
```

When the graph changes, pass the result from before as the second argument, as in `graphElement(next, graph)`. Its nodes then [stay where they are](../ipp-graph/README.md#on-the-grid) as far as possible.

`graph` is Mermaid or [`@ipp/graph`](../ipp-graph/README.md) data. [Layout annotations](../ipp-graph/README.md#layout-annotations) choose platforms, rows and order. `graph.pressed(scene.pick(action))` gives the ID of the pressed node. `scene.touch(payload)` lights up the node under the pointer. An assistant also reads the [states](../ipp-graph/README.md#what-a-graph-does) of nodes and links.

## Text entry and pictures

`input` draws a field and what you pass as `value`. Pressing it sends `action`. The Shell owns the keyboard, so [ask it for text](../../.agents/skills/aos-build-application/SKILL.md) and draw the result. The description says whether the field is empty, never what it contains.

`image` takes `pixels` as straight-alpha sRGB, four bytes each, up to 16 MB. It shrinks to fit and never grows. Its label is all an assistant learns about it.

## Gaps

`gaps` lists the vocabulary's elements without a drawing here. It is empty today. A new element in the vocabulary appears in `gaps` and breaks nothing.
