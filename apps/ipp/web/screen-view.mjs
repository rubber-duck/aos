import { pickControl } from "./navigation.mjs";
import { boxProjection, planeProjection } from "./projection.mjs";
import { formatMermaid, parseMermaid, readNodes } from "./semantics.mjs";

const budget = 100;
const history = 200;
const quote = (label) => JSON.stringify(label);
const stateOf = ({ agent, failed }) => ({
  from: agent,
  ...(failed && { status: "could not be drawn" }),
});
// An overview has a short label for each element. Reading one element shows
// all of it.
const longest = 200;
const short = (label) => {
  const chars = Array.from(label);
  return chars.length > longest
    ? `${chars.slice(0, longest - 1).join("")}…`
    : label;
};

// Where something is on the floor of its Area, see `Place` in world/room.ts.
/** A region of a panel, as far as it can be seen there. */
function onPane(at, { x, y, z, width, height, units }) {
  const left = Math.max(0, at.x / units),
    right = Math.min(width, (at.x + at.width) / units);
  const top = Math.max(0, at.y / units),
    bottom = Math.min(height, (at.y + at.height) / units);
  if (left >= right || top >= bottom) return;
  return {
    low: [x + left, y + height - bottom, z],
    high: [x + right, y + height - top, z],
    side: x,
    width,
  };
}
/** An element leaves out what is false, so only an empty field says so. */
const typed = ({ role, state }) => role === "input" && !state?.empty;
// A whole application is its floor. This stays inside the line of the focus.
const onFloor = ({ width, depth }) => ({
  low: [0.2, 0.02, 0.2],
  high: [width - 0.2, 0.02, depth - 0.2],
});
const inSpace = ({ at, size }) => ({
  low: at.map((n, i) => n - size[i] / 2),
  high: at.map((n, i) => n + size[i] / 2),
});
function around(places) {
  const [first] = places;
  const ends = (end, pick) =>
    first[end].map((_, i) => pick(...places.map((p) => p[end][i])));
  return { ...first, low: ends("low", Math.min), high: ends("high", Math.max) };
}

// What the user sees, as text for an assistant. Applications describe their
// own elements. This adds where each one is on screen, what the user points
// at, and a short number that stands for it as long as this screen exists.
export function screenView(identify) {
  const pages = new Map();
  const numbers = new Map();
  const known = new Map();
  const graphs = new Map();
  const gone = [];
  let input,
    pointer,
    marked = [],
    by,
    reveal,
    revision = 0,
    summary = "",
    current = { list: [], byNumber: new Map() };

  function numberOf(key) {
    if (!numbers.has(key)) numbers.set(key, numbers.size + 1);
    return numbers.get(key);
  }
  // A graph rarely changes between two reads, and parsing it is the slow part.
  function graphOf(source) {
    if (!graphs.has(source)) {
      if (graphs.size >= 16) graphs.delete(graphs.keys().next().value);
      let graph;
      try {
        graph = parseMermaid(source);
      } catch {
        // The label and position still help when the text is not a graph.
      }
      graphs.set(source, graph);
    }
    return graphs.get(source);
  }

  function compose() {
    const list = [];
    if (!input) return { list, byNumber: new Map() };
    const { areas, surfaceOf, camera, viewport, active } = input;
    const { stageOf = () => undefined, cards = [], side } = input;
    // What the Shell draws is in screen coordinates already.
    const flat = { rect: (at) => ({ ...at, slope: 0 }) };
    const box = boxProjection(viewport.width, viewport.height, camera);
    const planeOf = (area, pane) => {
      const plane = planeProjection(viewport, camera, area, pane);
      return plane && { rect: plane.rect, place: (at) => onPane(at, pane) };
    };
    function add(entry) {
      entry.number = numberOf(entry.key);
      entry.children = [];
      const { rect } = entry;
      entry.visible =
        !!rect &&
        rect.x < viewport.width &&
        rect.x + rect.width > 0 &&
        rect.y < viewport.height &&
        rect.y + rect.height > 0;
      list.push(entry);
      entry.parent?.children.push(entry);
      return entry;
    }
    // Adds what an actor describes, below `entry`. Graphs stand in the World
    // as volumes, or lie on a panel like everything else.
    function describer(owner, more, volumes = []) {
      const { area } = more;
      function collect(nodes, parent, plane) {
        for (const node of nodes) {
          const entry = add({
            key: `${owner}#${node.id}`,
            role: node.role,
            kind: node.kind,
            label: node.label,
            state: node.state,
            parent,
            ...more,
            rect: node.at && plane ? plane.rect(node.at) : undefined,
            place: node.at && plane?.place?.(node.at),
          });
          if (node.source) graph(entry, node, plane);
          else collect(node.children ?? [], entry, plane);
        }
      }
      function graph(entry, node, plane) {
        const { id, source, view, state, children = [] } = node;
        entry.graph = graphOf(source);
        if (!entry.graph) return collect(children, entry, plane);
        // What is known about the nodes besides their place in the graph.
        const about = new Map();
        (function visit(nodes) {
          for (const n of nodes) {
            about.set(`${owner}#${n.id}`, n);
            visit(n.children ?? []);
          }
        })(children);
        entry.members = new Map();
        const places = new Map(volumes.map((v) => [v.action, v]));
        for (const node of entry.graph.nodes) {
          const volume = places.get(`graph:${view}:${node.id}`);
          const rect =
            volume &&
            box(
              [
                area.x + volume.at[0],
                area.elevation + volume.at[1],
                area.z + volume.at[2],
              ],
              volume.size,
            );
          if (rect) rect.volume.shape = volume.shape;
          const key = `${owner}#${id}/${node.id}`;
          const own = about.get(key) ?? about.get(`${owner}#${node.id}`);
          const selected = state?.focus === node.id;
          entry.members.set(
            node.id,
            add({
              key,
              role: "item",
              kind: own?.kind,
              label: node.label,
              parent: entry,
              ...more,
              rect: rect ?? (own?.at && plane ? plane.rect(own.at) : undefined),
              place: volume
                ? inSpace(volume)
                : own?.at && plane?.place?.(own.at),
              volume,
              state:
                own?.state || selected
                  ? { ...own?.state, ...(selected && { selected }) }
                  : undefined,
            }),
          );
        }
        const rects = entry.children.map((c) => c.rect).filter(Boolean);
        if (!rects.length) return;
        const x = Math.min(...rects.map((r) => r.x)),
          y = Math.min(...rects.map((r) => r.y));
        entry.rect = {
          x,
          y,
          width: Math.max(...rects.map((r) => r.x + r.width)) - x,
          height: Math.max(...rects.map((r) => r.y + r.height)) - y,
        };
        entry.visible = entry.children.some((c) => c.visible);
        const inside = entry.children.map((c) => c.place).filter(Boolean);
        entry.place = inside.length ? around(inside) : undefined;
      }
      return collect;
    }
    for (const area of areas) {
      const shown = surfaceOf(area);
      // What the Shell itself knows of a Stage. Its elements belong to the
      // Stage and not to the application that draws them.
      const stage = stageOf(area);
      const owner = stage?.address ?? identify(area.owner);
      const solid = box(
        [
          area.x + area.width / 2,
          area.elevation + (shown?.height ?? 2) / 2,
          area.z + area.depth / 2,
        ],
        [area.width, shown?.height ?? 2, area.depth],
      );
      const app = add({
        key: stage?.address ?? `${identify(area.address)}`,
        role: stage ? "stage" : "application",
        label: stage?.title || area.title || area.owner,
        ...(stage && { state: stateOf(stage) }),
        area,
        rect: { ...solid, volume: undefined },
        focused: area.address === active,
        silent: true,
      });
      const collect = describer(owner, { area }, shown?.volumes);
      if (stage) {
        const [pane] = shown?.planes ?? [];
        const plane = pane && planeOf(area, pane);
        app.silent = false;
        collect(readNodes(stage.nodes).nodes, app, plane);
        continue;
      }
      if (!shown) continue;
      // An application can describe only itself. Its address comes from the
      // registry and its report cannot name another one.
      const seen = new Set();
      const report = (nodes, plane) => {
        const { nodes: valid } = readNodes(nodes);
        const fresh = valid.filter(({ id }) => !seen.has(id) && seen.add(id));
        if (fresh.length) app.silent = false;
        collect(fresh, app, plane);
      };
      for (const pane of shown.planes ?? [])
        if (pane.elements) report(pane.elements, planeOf(area, pane));
      report(shown.elements);
      // Its panel in the Shell is flat, like a card, and stays its own.
      if (side?.area === area.address && side.owner === area.owner) {
        app.silent = false;
        const { nodes } = readNodes(side.elements);
        describer(owner, { area, card: true })(nodes, app, flat);
      }
    }
    // Cards are drawn by the Shell itself.
    for (const { address, title, rect, elements, ...stage } of cards) {
      const card = add({
        key: address,
        role: "stage",
        label: title,
        state: stateOf(stage),
        rect: { ...rect, slope: 0 },
        card: true,
      });
      const collect = describer(address, { card: true });
      collect(readNodes(elements).nodes, card, flat);
    }
    return { list, byNumber: new Map(list.map((e) => [e.number, e])) };
  }

  function pointedAt({ list }) {
    if (!pointer || input.modal) return;
    // A tray icon or menu on top of the scene is not part of any application.
    const hit = pickControl(input.controls, pointer.x, pointer.y);
    const own = hit?.overlay && hit.application;
    if (hit?.overlay && !hit.stage && !own) return;
    const under = (e) =>
      own ? e.card && e.area : hit?.stage ? e.card && !e.area : !e.card;
    const targets = list
      .filter((e) => e.rect && (hit?.stage || e.parent) && under(e))
      .map((entry) => ({ ...entry.rect, entry }));
    // Prefer one node over the outline of the whole graph around it.
    const solids = targets.filter((t) => t.volume);
    return (
      pickControl(solids, pointer.x, pointer.y) ??
      pickControl(
        targets.filter((t) => !t.volume),
        pointer.x,
        pointer.y,
      )
    )?.entry;
  }

  function line(entry, whole = false) {
    const { role, kind, state = {} } = entry;
    const label = whole ? entry.label : short(entry.label);
    const facts = [];
    const flags = [];
    for (const [key, value] of Object.entries(state)) {
      if (value === true)
        flags.push(key === "attention" ? "needs attention" : key);
      else if (role === "graph" && key === "focus") continue;
      else if (value !== false)
        facts.push(key === "status" ? String(value) : `${key} ${value}`);
    }
    if (entry.focused) flags.push("focused");
    if (entry.pointed) flags.push("pointed at");
    if (entry.rect && !entry.visible) flags.push("off screen");
    if (entry.silent) flags.push("does not describe its contents");
    return (
      `${kind || role} ${quote(label)}` +
      (facts.length ? ` · ${facts.join(" · ")}` : "") +
      (flags.length ? ` [${flags.join(", ")}]` : "")
    );
  }

  // Work out what changed since the last look. Nothing runs while nobody
  // reads, however often the screen itself is drawn.
  function look() {
    const next = compose();
    const pointed = pointedAt(next);
    if (pointed) pointed.pointed = true;
    const name = (e) => `${e.number} ${e.kind || e.role} ${quote(e.label)}`;
    const place = (e) =>
      e.parent ? `${name(e)} in ${name(e.parent)}` : name(e);
    const selected = next.list.filter((e) => e.state?.selected === true);
    const header = [
      input?.modal &&
        "A dialog is open over the applications. Its contents are not shown here.",
      pointed && `pointed at: ${place(pointed)}`,
      selected.length &&
        `selected: ${selected.slice(0, 5).map(place).join(", ")}`,
    ]
      .filter(Boolean)
      .join("\n");
    let changed = header !== summary;
    const at = revision + 1;
    for (const entry of next.list) {
      const text = line(entry);
      const edges =
        entry.graph && formatMermaid(entry.graph, { name: namer(entry) });
      const old = known.get(entry.number);
      entry.text = text;
      if (old?.text === text && old.edges === edges) continue;
      known.set(entry.number, { text, edges, revision: at });
      changed = true;
    }
    for (const number of known.keys())
      if (!next.byNumber.has(number)) {
        known.delete(number);
        gone.push({ number, revision: at });
        changed = true;
      }
    gone.splice(0, gone.length - history);
    summary = header;
    if (changed) revision = at;
    // What the first lines say by name.
    next.named = [pointed, ...selected.slice(0, 5)].flatMap((e) =>
      e ? [e, ...(e.parent ? [e.parent] : [])] : [],
    );
    current = next;
    return next;
  }

  const namer = (entry) => (id) => String(entry.members.get(id)?.number ?? id);

  // Choose what fits, most relevant first. A parent always comes with its
  // children, so every line has its context.
  function choose(list, root) {
    const chosen = new Set();
    function take(entry) {
      for (let e = entry; e && !chosen.has(e); e = e.parent) chosen.add(e);
    }
    const inside = (entry) => {
      if (!root) return true;
      for (let e = entry; e; e = e.parent) if (e === root) return true;
      return false;
    };
    const candidates = list.filter(inside);
    const app = (entry) => {
      let e = entry;
      while (e.parent) e = e.parent;
      return e;
    };
    const important = (e) => e.pointed || e.state?.selected === true;
    const near = new Set();
    for (const e of candidates.filter((c) => important(c) && c.parent?.graph)) {
      const { graph, members } = e.parent;
      for (const { source, target } of graph.edges) {
        const a = members.get(source),
          b = members.get(target);
        if (a === e) near.add(b);
        if (b === e) near.add(a);
      }
    }
    const ranks = [
      (e) => !e.parent || e === root,
      important,
      (e) => near.has(e),
      (e) => e.state?.attention === true,
      (e) => (root || app(e).focused) && e.visible,
      (e) => root || app(e).focused,
      (e) => e.card,
      // Someone typing in Chat usually asks about what is open beside it.
      (e) => e.visible,
    ];
    for (const rank of ranks)
      for (const entry of candidates) {
        if (chosen.size >= budget) return chosen;
        if (rank(entry)) take(entry);
      }
    return chosen;
  }

  function print(chosen, roots, root) {
    const out = [];
    function rest(entry, shown, pad) {
      const count = entry.children.length - shown.length;
      if (!count) return;
      const loud = entry.children.filter(
        (c) => !chosen.has(c) && c.state?.attention === true,
      ).length;
      out.push(
        `${pad}${shown.length ? "and " : ""}${count} ${shown.length ? "more" : count === 1 ? "element" : "elements"}` +
          `${loud ? `, ${loud} needing attention` : ""}, read element ${entry.number}`,
      );
    }
    function write(entry, depth) {
      const pad = "  ".repeat(depth);
      const text = entry === root ? line(entry, true) : entry.text;
      out.push(`${pad}${entry.number} ${text}`);
      const shown = entry.children.filter((c) => chosen.has(c));
      if (entry.graph && shown.length) {
        const ids = new Set(
          [...entry.members].filter(([, e]) => chosen.has(e)).map(([id]) => id),
        );
        const { layout, warnings, ...graph } = entry.graph;
        const whole = ids.size === graph.nodes.length;
        const nodes = graph.nodes.filter((n) => ids.has(n.id));
        // Keep the groups that still have something in them.
        const parents = new Map(graph.groups.map((g) => [g.id, g.group]));
        const used = new Set();
        for (const { group } of nodes)
          for (let g = group; g; g = parents.get(g)) used.add(g);
        const text = formatMermaid(
          {
            ...graph,
            nodes,
            groups: graph.groups.filter((g) => used.has(g.id)),
            edges: graph.edges.filter(
              (e) => ids.has(e.source) && ids.has(e.target),
            ),
            ...(whole && { layout }),
          },
          { name: namer(entry) },
        );
        for (const row of text.trimEnd().split("\n"))
          out.push(`${pad}  ${row}`);
        // Mermaid has no place for these, so list the ones that stand out.
        for (const e of shown)
          if (e.pointed || Object.keys(e.state ?? {}).length)
            out.push(`${pad}  ${e.number} ${e.text}`);
      } else for (const child of shown) write(child, depth + 1);
      rest(entry, shown, `${pad}  `);
    }
    for (const root of roots) write(root, 0);
    return out;
  }

  function find(number) {
    const entry = current.byNumber.get(number);
    if (!entry)
      throw Error(
        `Element ${number} is not on screen. Read the screen again for current numbers.`,
      );
    return entry;
  }

  return {
    update(next) {
      input = next;
    },
    point(at) {
      pointer =
        Number.isFinite(at?.x) && Number.isFinite(at?.y) ? at : undefined;
    },
    /**
     * Everything, one element in full, or only what changed since a read.
     * `given` has the numbers of the elements whose text is in the answer. It
     * stays here, for the marks that show the user what was given away.
     */
    read({ element, since, search } = {}, owner) {
      const { list, named } = look();
      const numbersOf = (entries) => [
        ...new Set([...named, ...entries].map((e) => e.number)),
      ];
      if (search) {
        const { text = "", limit = 5, cursor } = search;
        const previous = pages.get(cursor);
        if (
          cursor !== undefined &&
          (!previous ||
            previous.owner !== owner ||
            previous.text !== text ||
            previous.revision !== revision ||
            previous.limit !== limit)
        )
          throw Error("Screen or search changed. Start a new search.");
        const words = text.trim().toLowerCase().split(/\s+/);
        const results = list
          .filter((e) => words.every((w) => e.text.toLowerCase().includes(w)))
          .sort((a, b) => a.number - b.number);
        const offset = previous?.offset ?? 0;
        const matches = results.slice(offset, offset + limit).map((e) => ({
          element: e.number,
          text: short(e.text),
          visible: e.visible,
        }));
        let next = null;
        if (offset + limit < results.length) {
          next = crypto.randomUUID();
          if (pages.size >= 128) pages.delete(pages.keys().next().value);
          pages.set(next, {
            owner,
            text,
            limit,
            revision,
            offset: offset + limit,
          });
        }
        return {
          revision,
          summary: short(summary),
          matches,
          cursor: next,
          given: [
            ...new Set([
              ...named.map((e) => e.number),
              ...matches.map((m) => m.element),
            ]),
          ],
        };
      }
      const title = `screen ${revision}`;
      const marks = marked
        .map((m) => numbers.get(m.key))
        .filter((n) => current.byNumber.has(n));
      const header = [
        summary,
        marks.length && `highlighted: ${marks.join(", ")}`,
      ].filter(Boolean);
      const oldest = gone.length === history ? gone[0].revision : 0;
      if (
        element === undefined &&
        Number.isSafeInteger(since) &&
        since > 0 &&
        since <= revision &&
        since >= oldest
      ) {
        const changed = list.filter(
          (e) => known.get(e.number).revision > since,
        );
        if (changed.length <= budget / 2) {
          const left = gone.filter((g) => g.revision > since);
          return {
            revision,
            given: numbersOf(changed),
            text: [
              `${title}, changes since ${since}`,
              ...header,
              ...changed.map((e) => `${e.number} ${e.text}`),
              left.length && `gone: ${left.map((g) => g.number).join(", ")}`,
              !changed.length && !left.length && "Nothing else changed.",
            ]
              .filter(Boolean)
              .join("\n"),
          };
        }
      }
      const root = element === undefined ? undefined : find(element);
      const chosen = choose(list, root);
      const roots = root ? [root] : list.filter((e) => !e.parent);
      return {
        revision,
        given: numbersOf(chosen),
        text: [
          title,
          ...header,
          ...print(chosen, roots, root),
          !list.length && "No applications are open.",
        ]
          .filter(Boolean)
          .join("\n"),
      };
    },
    /** The numbers of all that is in view, as in a picture of the screen. */
    visible: () =>
      compose()
        .list.filter((e) => e.visible)
        .map((e) => e.number),
    /** Which of these `numbers` changed after `revision`. */
    since: (revision, numbers) =>
      numbers.filter((n) => known.get(n)?.revision > revision),
    /**
     * Where to mark what was given away, see `given` in reading.mjs. If parts
     * of something are marked, it needs no mark itself.
     */
    traces(given) {
      if (!given.size) return [];
      const covered = new Set();
      const found = [];
      for (const entry of compose().list.toReversed()) {
        const { number, area, card, rect, place, visible, parent } = entry;
        const mark = given.get(number);
        // Without a place of its own, all that is left is the floor.
        const seen = card ? visible : place || !parent;
        if (mark && seen && !covered.has(entry)) {
          covered.add(entry);
          found.push({
            id: String(number),
            n: mark.n,
            // They only know that something was typed here, not what. A picture
            // shows it.
            ...(typed(entry) && !mark.picture && { held: true }),
            ...(card ? { rect } : { area: area.address, ...place }),
          });
        }
        if (parent && covered.has(entry)) covered.add(parent);
      }
      return found.reverse();
    },
    /** Highlight these elements, replacing the previous highlight. */
    focus(elements, note, reader) {
      look();
      const entries = [...new Set(elements)].map(find);
      by = reader;
      marked = entries.map(({ key }, i) => ({
        key,
        note: i === 0 ? note : undefined,
      }));
      return {
        focused: entries.map((e) => e.number),
        offscreen: entries.filter((e) => !e.visible).map((e) => e.number),
      };
    },
    clear() {
      marked = [];
    },
    /** Where one element is on this frame, while it is in view. */
    place(number) {
      const entry = compose().byNumber.get(number);
      return entry?.visible ? entry.rect : undefined;
    },
    /** The address of the agent that highlights. */
    get by() {
      return marked.length ? by : undefined;
    },
    /** Where the highlighted elements are in the frame being drawn. */
    marks() {
      if (!marked.length) return [];
      const { list } = compose();
      const byKey = new Map(list.map((e) => [e.key, e]));
      // What a note should rather not cover.
      const others = list
        .filter((e) => e.visible && e.parent && !e.children.length)
        .map((e) => e.rect);
      return marked.flatMap(({ key, note }) => {
        const entry = byKey.get(key);
        return entry?.rect
          ? [
              {
                id: String(entry.number),
                rect: entry.rect,
                visible: entry.visible,
                ...(entry.card
                  ? { card: true }
                  : {
                      area: entry.area.address,
                      place: entry.place ?? onFloor(entry.area),
                    }),
                note,
                ...(note && { others }),
                label: entry.label,
              },
            ]
          : [];
      });
    },
    // The camera belongs to the page's own queue of frames. Leave the request
    // here and let the next frame pick it up.
    requestReveal(number) {
      look();
      find(number);
      reveal?.fail(Error("Replaced by a newer request"));
      return new Promise((done, fail) => {
        reveal = { element: number, done, fail };
      });
    },
    takeReveal() {
      const request = reveal;
      reveal = undefined;
      return request;
    },
    locate(number) {
      look();
      const entry = current.byNumber.get(number);
      if (!entry) return {};
      const { area, volume, card } = entry;
      return {
        area,
        card,
        target: volume && {
          at: [
            area.x + volume.at[0],
            area.elevation + volume.at[1],
            area.z + volume.at[2],
          ],
          size: volume.size,
        },
      };
    },
  };
}
