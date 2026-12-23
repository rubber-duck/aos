import { palette } from "./cyber-glass.mjs";
import { role } from "./instances.mjs";
import { drawElements } from "./semantics.mjs";
import { incoming } from "./shell.mjs";

const advance = 0.54;
const pageOfRows = 8;
// A press this soon after a question changed was meant for the previous one.
const settle = 350;

const asks = (e) =>
  ["choice", "input"].includes(e.type) || (e.type === "table" && e.select);
const placeholders = { number: "Number", date: "YYYY-MM-DD" };
// Everything an answer depends on. Progress and new rows are not part of it.
const question = ({ title, elements }) =>
  JSON.stringify([title, elements.filter((e) => e.type !== "progress")]);

function shift(card, dx, dy) {
  const move = (at) => ({ ...at, x: at.x + dx, y: at.y + dy });
  const node = (n) => ({
    ...n,
    ...(n.at && { at: move(n.at) }),
    ...(n.children && { children: n.children.map(node) }),
  });
  return {
    ...card,
    x: dx,
    y: dy,
    parts: card.parts.map(move),
    controls: card.controls.map(move),
    elements: card.elements.map(node),
  };
}

/**
 * Draws the Worlds this workspace has open. An agent sends only elements. The
 * Shell decides where a card goes, draws it with its own code and collects the
 * answer, so a card can never look like another application.
 */
export async function startWorlds(host, alias, session, repaint) {
  const worlds = new Map();
  const tables = new Map();
  let editing, front, asking;

  function apply({ world: next, gone }) {
    if (gone) {
      worlds.delete(gone);
      for (const key of tables.keys())
        if (key.startsWith(`${gone}#`)) tables.delete(key);
      if (editing?.world === gone) editing = undefined;
      if (front === gone) front = undefined;
      return;
    }
    const old = worlds.get(next.address);
    const asked = question(next);
    const changed = !old || old.asked !== asked;
    // Keep what was typed or picked while the element still means the same.
    const same = new Set(
      (old?.elements ?? []).map((element) => JSON.stringify(element)),
    );
    const values = Object.fromEntries(
      Object.entries(old?.values ?? {}).filter(([id]) =>
        next.elements.some((e) => e.id === id && same.has(JSON.stringify(e))),
      ),
    );
    worlds.set(next.address, {
      ...next,
      asked,
      values,
      page: old?.page ?? 0,
      sending: false,
      error: changed ? undefined : old.error,
      changedAt: changed ? performance.now() : old.changedAt,
    });
    if (!old) front = next.address;
    if (changed) asking = true;
    if (
      editing?.world === next.address &&
      !next.elements.some((e) => e.id === editing.element && e.type === "input")
    )
      editing = undefined;
  }

  const address = `${host.namespace}/worlds`;
  const entry = host.register(
    address,
    {
      actorType: "worlds",
      description: "Private updates to the Worlds this screen draws",
      messages: {
        "worlds.changed": incoming("Add, change or remove one World"),
      },
    },
    async (request) => {
      if (
        request.from.id !== session.worldSource ||
        request.from.address !== `${alias}/session`
      )
        throw Error("Unexpected World source");
      apply(request.message.payload);
      repaint();
    },
    false,
  );
  const record = host.core({ op: "description", address });
  const grant = await role(host, "worlds", record, ["worlds.changed"]);
  await host.call(`${host.namespace}/_auth`, "auth.roles.assign", {
    ...grant,
    subject: session.worldSource,
  });
  const server = (type, payload) =>
    host.call(`${alias}/session`, type, payload);
  await server("worlds.open", { callbackId: entry.actor.id });

  function rowsOf(world, element) {
    const key = `${world.address}#${element.id}`;
    if (!tables.has(key)) tables.set(key, { offset: 0, rows: [] });
    const table = tables.get(key);
    const wanted = `${table.offset}/${world.fresh?.[element.id] ?? 0}`;
    if (table.loaded !== wanted) {
      table.loaded = wanted;
      server("worlds.rows", {
        world: world.address,
        element: element.id,
        offset: table.offset,
      })
        .then(({ rows, total }) =>
          Object.assign(table, { rows, total, error: undefined }),
        )
        .catch(() =>
          // The reason can name actors the user never heard of.
          Object.assign(table, {
            rows: [],
            total: undefined,
            error: "This data is not available right now.",
          }),
        )
        .finally(() => {
          // Only the newest request decides what is shown.
          if (table.loaded === wanted) repaint();
        });
    }
    return table;
  }

  // One World element becomes one or more elements of the shared vocabulary.
  function translate(world, element) {
    const { id, type, label } = element;
    const value = world.values[id];
    if (type === "choice")
      return [
        {
          type,
          id,
          label,
          action: `pick:${id}`,
          options: element.options.map((option, i) => ({
            id: String(i),
            label: option,
          })),
          selected: [value ?? []]
            .flat()
            .map((v) => String(element.options.indexOf(v))),
          disabled: world.sending,
        },
      ];
    if (type === "input")
      return [
        {
          type,
          id,
          label,
          action: `edit:${id}`,
          placeholder: placeholders[element.kind] ?? "Type here",
          value,
          disabled: world.sending,
        },
      ];
    if (type !== "table") return [element];
    const { rows, total, offset, error } = rowsOf(world, element);
    const next = offset + rows.length;
    const more =
      total === undefined ? rows.length === pageOfRows : next < total;
    return [
      {
        type,
        id,
        label,
        columns: element.columns,
        rows,
        ...(element.select && { action: `row:${id}`, selected: value }),
      },
      ...(error
        ? [{ type: "text", id: `${id}.error`, label: error, tone: "error" }]
        : []),
      ...(offset || more
        ? [
            {
              type: "choice",
              id: `${id}.pages`,
              label: `Rows ${offset + 1} to ${next}${total === undefined ? "" : ` of ${total}`}`,
              action: `rows:${id}`,
              options: [
                ...(offset ? [{ id: "back", label: "Previous" }] : []),
                ...(more ? [{ id: "next", label: "Next" }] : []),
              ],
            },
          ]
        : []),
    ];
  }

  // A card at the origin. `limit` is the tallest it may be.
  function draw(world, width, limit, scale) {
    const pad = 14;
    const inside = width - pad * 2;
    const parts = [],
      controls = [];
    const surface = { parts, controls, ink: palette, scale };
    const text = (x, y, value, size, color, more) =>
      parts.push({ x, y, label: value, size, color, layer: 4, ...more });
    const cut = (value, size, space) => {
      const n = Math.max(1, Math.floor(space / (size * advance)));
      return value.length > n ? `${value.slice(0, n - 1)}…` : value;
    };
    const head = 50;
    const title = 17,
      small = 12;
    text(pad, 8, cut(world.title, title, inside - 34), title, palette.text, {
      bold: true,
    });
    const from = world.agent.replace(/^\/local\//, "");
    text(
      pad,
      30,
      cut(world.gone ? `${from} has ended` : from, small, inside - 34),
      small,
      world.gone ? palette.amber : palette.accent,
    );
    parts.push({
      x: width - 32,
      y: 13,
      width: 18,
      height: 18,
      color: palette.text,
      layer: 4,
      finish: "closeIcon",
    });
    controls.push({
      x: width - 44,
      y: 0,
      width: 44,
      height: 44,
      action: "close",
      tip: "Dismiss",
    });

    const questions = world.elements.filter(asks);
    const single =
      questions.length === 1 &&
      questions[0].type === "choice" &&
      !questions[0].multiple;
    const items = world.elements.flatMap((e) => translate(world, e));
    const button = 34 * scale;
    const gap = 8 * scale;
    const room = limit - head - button - pad - gap;
    const pages = [[]];
    let used = 0;
    for (const item of items) {
      const { height } = drawElements(
        { ...surface, parts: [], controls: [] },
        { x: 0, y: 0, width: inside, height: Infinity },
        [item],
      );
      if (pages.at(-1).length && used + height > room) {
        pages.push([]);
        used = 0;
      }
      pages.at(-1).push(item);
      used += height + gap;
    }
    world.page = Math.min(world.page, pages.length - 1);
    const active = editing?.world === world.address ? editing.element : null;
    const body = drawElements(
      surface,
      { x: pad, y: head, width: inside, height: Infinity },
      // The live editor sits on top of its field and shows its own text.
      pages[world.page].map((item) =>
        item.type === "input" && item.id === active
          ? { ...item, value: "", placeholder: "" }
          : item,
      ),
    );
    let y = head + body.height + gap;
    for (const node of body.elements)
      if (node.id === active && node.role === "input") {
        const { empty, ...state } = node.state ?? {};
        node.state = world.values[active] ? state : { ...state, empty };
      }
    const field = controls.find((c) => c.action === `edit:${active}`);
    if (field) {
      const { kind, label } = world.elements.find((e) => e.id === active);
      field.editorLayer = 5;
      field.editor = {
        key: active,
        initial: world.values[active] ?? "",
        placeholder: placeholders[kind] ?? "Type here",
        maxLength: 2000,
        submit: "next",
        label,
        mode: "line",
      };
    }
    // Choices and rows already show what a tip would repeat.
    for (const c of controls) if (c.action !== "close") delete c.tip;

    if (world.error) {
      const note = drawElements(
        surface,
        { x: pad, y, width: inside, height: Infinity },
        [
          {
            type: "text",
            id: "world.error",
            label: world.error,
            tone: "error",
          },
        ],
      );
      body.elements.push(...note.elements);
      y += note.height + gap;
    }
    const last = world.page === pages.length - 1;
    const buttons = [
      world.page > 0 && {
        id: "world.back",
        label: "Back",
        action: "page:back",
      },
      !last && { id: "world.next", label: "Next", action: "page:next" },
      last &&
        questions.length > 0 &&
        !single && {
          id: "world.submit",
          label: world.sending ? "Sending" : "Submit",
          action: "submit",
          disabled: world.sending,
        },
    ].filter(Boolean);
    const each = (inside + 8) / Math.max(1, buttons.length);
    buttons.forEach((value, i) => {
      const { elements } = drawElements(
        surface,
        {
          x: pad + i * each,
          y,
          width: each - 8,
          height: Infinity,
        },
        [{ type: "button", ...value }],
      );
      body.elements.push(...elements);
    });
    if (buttons.length) y += button + gap;
    const height = Math.ceil(y + pad - gap);
    parts.unshift({
      x: 0,
      y: 0,
      width,
      height,
      color: palette.page,
      layer: 0,
      finish: "dialog",
    });
    // The plate itself takes presses, so none reach what is behind it.
    controls.unshift({ x: 0, y: 0, width, height, action: "" });
    return { parts, controls, elements: body.elements, width, height, single };
  }

  // Only a title. Pressing it swaps it with the card that is open.
  function fold(world, width, full) {
    const height = 40;
    const label = world.title.slice(0, Math.floor((width - 56) / 8.1));
    const hide = ({ at, children, ...node }) => ({
      ...node,
      ...(children && { children: children.map(hide) }),
    });
    return {
      width,
      height,
      single: false,
      elements: full.elements.map(hide),
      parts: [
        {
          x: 0,
          y: 0,
          width,
          height,
          color: palette.page,
          layer: 0,
          finish: "dialog",
        },
        { x: 14, y: 11, label, size: 15, color: palette.text, layer: 4 },
        {
          x: width - 32,
          y: 11,
          width: 17,
          height: 17,
          color: palette.text,
          layer: 4,
          finish: "expandIcon",
        },
      ],
      controls: [{ x: 0, y: 0, width, height, action: "front" }],
    };
  }

  // Join a card to the element it is about with one bent line.
  function connect(card, rect) {
    const line = { color: palette.accent, alpha: 0.8, layer: 0 };
    const cx = rect.x + rect.width / 2,
      cy = rect.y + rect.height / 2;
    const y = Math.max(card.y + 20, Math.min(card.y + card.height - 20, cy));
    const right = card.x > cx;
    const start = right ? card.x : card.x + card.width;
    const end = right ? rect.x + rect.width : rect.x;
    if (right ? end >= start : end <= start) return [];
    return [
      {
        ...line,
        x: Math.min(start, end),
        y,
        width: Math.abs(start - end),
        height: 2,
      },
      ...(Math.abs(cy - y) > 2
        ? [
            {
              ...line,
              x: end,
              y: Math.min(cy, y),
              width: 2,
              height: Math.abs(cy - y),
            },
          ]
        : []),
    ];
  }

  /**
   * Place every open World on this frame. `locate` finds the element that a
   * World is about, while that element is in view.
   */
  function cards({ width, height }, overlay, locate) {
    const list = [...worlds.values()].sort((a, b) => a.created - b.created);
    if (!list.length) return { parts: [], controls: [], list: [] };
    const compact = width < 680;
    const scale = compact ? 1.3 : 1;
    const edge = compact ? 12 : Math.min(28, Math.round(width * 0.021));
    const w = Math.min(width - edge * 2, compact ? 520 : 340);
    const left = width - edge - w;
    const beside = (c) => c.x < left + w && c.x + c.width > left;
    const { controls } = overlay;
    const top =
      8 +
      Math.max(
        52,
        ...controls
          .filter((c) => c.anchor === "top-right" && beside(c))
          .map((c) => c.y + c.height),
      );
    const bottom =
      Math.min(
        height - 4,
        ...controls
          .filter((c) => c.anchor?.startsWith("bottom-") && beside(c))
          .map((c) => c.y),
      ) - 8;
    const limit = Math.max(180, bottom - top);
    const placed = [];
    const overlap = (a, b) =>
      Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
      Math.max(
        0,
        Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y),
      );

    const waiting = [];
    for (const world of list) {
      const full = draw(world, w, limit, scale);
      const rect = !compact && world.near ? locate(world.near) : undefined;
      if (!rect) {
        waiting.push({ world, full });
        continue;
      }
      // Use the side that hides the least of what the card is about.
      const y = Math.max(
        top,
        Math.min(bottom - full.height, rect.y + rect.height / 2 - 40),
      );
      const spots = [rect.x + rect.width + 36, rect.x - w - 36]
        .map((x) => Math.max(edge, Math.min(width - edge - w, x)))
        .map((x) => ({ x, y, width: w, height: full.height }));
      const cost = (spot) =>
        [rect, rect, ...placed.map((p) => p.card)].reduce(
          (sum, other) => sum + overlap(spot, other),
          0,
        );
      const spot = cost(spots[1]) < cost(spots[0]) ? spots[1] : spots[0];
      placed.push({ world, card: shift(full, spot.x, spot.y), rect });
    }
    // Open the newest card, then as many of the others as fit.
    const gap = 8;
    const chosen = waiting.find((c) => c.world.address === front);
    const open = new Set([chosen ?? waiting.at(-1)]);
    let used = waiting.reduce((sum) => sum + 40 + gap, 0);
    for (const item of [...open, ...waiting]) {
      if (!item) continue;
      const extra = item.full.height - 40;
      if (!open.has(item) && used + extra > bottom - top) continue;
      if (open.has(item) && item.counted) continue;
      item.counted = true;
      open.add(item);
      used += extra;
    }
    let y = compact ? Math.max(top, bottom - used + gap) : top;
    for (const item of waiting) {
      const card = open.has(item) ? item.full : fold(item.world, w, item.full);
      if (y + card.height > height - 4) break;
      placed.push({ world: item.world, card: shift(card, left, y) });
      y += card.height + gap;
    }
    return {
      parts: placed.flatMap(({ card, rect }) => [
        ...(rect ? connect(card, rect) : []),
        ...card.parts,
      ]),
      controls: placed.flatMap(({ world, card }) =>
        card.controls.map((c) => ({
          ...c,
          overlay: true,
          world: world.address,
          version: world.version,
        })),
      ),
      list: placed.map(
        ({ world, card: { x, y, width, height, elements } }) => ({
          address: world.address,
          title: world.title,
          agent: world.agent,
          rect: { x, y, width, height },
          elements,
        }),
      ),
    };
  }

  async function submit(world) {
    if (world.sending) return;
    const { version, values } = world;
    world.sending = true;
    world.error = undefined;
    if (editing?.world === world.address) editing = undefined;
    try {
      await server("worlds.submit", {
        world: world.address,
        version,
        values,
      });
    } catch (error) {
      // The host checks the answer. Its reply is a sentence for the user.
      world.error = String(error.message ?? error)
        .replace(/^(Error: |world: )+/, "")
        .slice(0, 160);
    } finally {
      const current = worlds.get(world.address);
      if (current) {
        current.sending = false;
        current.error = world.error;
      }
      repaint();
    }
  }

  function press({ world: name, action, version }) {
    const world = worlds.get(name);
    if (!world || world.version !== version) return;
    const [verb, id, ...rest] = action.split(":");
    const detail = rest.join(":");
    const element = world.elements.find((e) => e.id === id);
    if (verb !== "edit") editing = undefined;
    if (verb === "close") {
      server("worlds.dismiss", { world: name }).catch((error) => {
        world.error = String(error.message ?? error);
        repaint();
      });
    } else if (verb === "front") front = name;
    else if (world.sending) return;
    else if (verb === "page") world.page += id === "next" ? 1 : -1;
    else if (verb === "edit" && element) editing = { world: name, element: id };
    else if (verb === "rows" && element) {
      const table = tables.get(`${name}#${id}`);
      if (table)
        table.offset = Math.max(
          0,
          table.offset + (detail === "next" ? pageOfRows : -pageOfRows),
        );
    } else if (verb === "row" && element) {
      if (world.values[id] === detail) delete world.values[id];
      else world.values[id] = detail;
    } else if (verb === "pick" && element) {
      const option = element.options[Number(detail)];
      const lone = world.elements.filter(asks).length === 1;
      const early = performance.now() - world.changedAt < settle;
      if (element.multiple) {
        const picked = new Set(world.values[id]);
        if (!picked.delete(option)) picked.add(option);
        world.values[id] = element.options.filter((o) => picked.has(o));
      } else if (!lone) world.values[id] = option;
      else if (!early) {
        world.values[id] = option;
        void submit(world);
      }
    } else if (verb === "submit") {
      if (performance.now() - world.changedAt >= settle) void submit(world);
    }
  }

  return {
    cards,
    press,
    repaint,
    /** Whether a question arrived or changed since the last call. */
    takeAsked() {
      const was = asking;
      asking = false;
      return was;
    },
    get editing() {
      return editing;
    },
    stopEditing() {
      editing = undefined;
    },
    /** Text from the live editor, in the order it was typed. */
    draft({ world: name, element, value }) {
      const world = worlds.get(name);
      if (!world || typeof value !== "string") return;
      if (value) world.values[element] = value;
      else delete world.values[element];
      if (editing?.world !== name || editing.element !== element) repaint();
    },
    /** Enter moves to the next field, then submits. */
    next({ world: name, key }) {
      const world = worlds.get(name);
      if (!world || editing?.world !== name) return;
      const fields = world.elements.filter((e) => e.type === "input");
      const following = fields[fields.findIndex((e) => e.id === key) + 1];
      if (following) editing = { world: name, element: following.id };
      else void submit(world);
    },
  };
}
