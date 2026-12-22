import type { GraphView, Flowchart } from "@ipp/graph";
import type { Widget } from "@ipp/shell";

// One focused route at a time. Keep captions in the overlay so the
// busiest hub can be inspected without covering neighboring nodes.
export function linkControls(
  graph: Flowchart,
  links: GraphView["connections"],
  focus: string,
  index?: number,
): Widget {
  const edge = index === undefined ? undefined : links[index];
  let text = links.length + (links.length === 1 ? " link" : " links");
  if (edge && index !== undefined) {
    const outgoing = edge.source === focus;
    const id = outgoing ? edge.target : edge.source;
    const name = graph.nodes.find((n) => n.id === id)?.label || id;
    const arrow =
      edge.arrow === "both"
        ? "<->"
        : edge.arrow === "none"
          ? "--"
          : outgoing
            ? "->"
            : "<-";
    const caption = [arrow, name, edge.label]
      .filter(Boolean)
      .join(" ")
      .replace(/[^ -~]/g, "?");
    text = index + 1 + "/" + links.length + " " + caption;
    if (text.length > 32) text = text.slice(0, 29) + "...";
  }
  return {
    anchor: "top-right",
    items: [
      { text: "<", action: "link-prev" },
      { text, action: "link-toggle", tone: edge ? "amber" : "accent" },
      { text: ">", action: "link-next" },
    ],
  };
}

export function linkIndex(action: string, count: number, index?: number) {
  if (action === "link-toggle") return index === undefined ? 0 : undefined;
  if (action === "link-prev") return ((index ?? 0) + count - 1) % count;
  if (action === "link-next") return ((index ?? -1) + 1) % count;
  throw Error("Unknown link control");
}
