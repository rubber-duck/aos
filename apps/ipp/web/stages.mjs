import { role } from "./areas.mjs";
import { palette } from "./cyber-glass.mjs";
import { seconds } from "./language.mjs";
import {
  drawScrolled,
  messageParts,
  nextInput,
  pressed,
  repeats,
  sends,
  settles,
  StageTree,
  stageContent,
  stageNodes,
} from "./semantics.mjs";
import { incoming } from "./shell.mjs";

const advance = 0.54;
const pageOfRows = 8;
// A press this soon after a question changed was meant for the previous one.
const settle = 350;

/** The sentence of an error, without the types that carried it here. */
const reasonOf = (error) =>
  String(error?.message ?? error).replace(/^((\w*Error|stage): )+/, "");

// Everything an answer depends on. Progress, states and what the user picked
// are not part of it.
const question = (tree) =>
  JSON.stringify([
    tree.stage.title,
    tree
      .all()
      .filter((e) => e.type !== "progress")
      .map(({ selected, value, status, order, ...e }) => e),
  ]);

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

const waits = (stage) => stage.request || (stage.waiting && !stage.gone);

/**
 * What became of each press. The server knows, except for a press that is on
 * its way there, or that never arrived. Every screen draws only this.
 */
const pressesOf = ({ presses, own }) => ({
  ...presses,
  ...Object.fromEntries(own ?? []),
});
/** An error that leaves open whether the server got the message. */
const undecided = (error) =>
  /outcome unknown|may not have arrived|Host closed/i.test(
    String(error?.message ?? error),
  );

// A permission request as a card. It says what this host's policy says and
// never decides anything. Review opens the trusted prompt.
function requestCard({
  address,
  id,
  scope,
  agent,
  created,
  what,
  size,
  sharing,
}) {
  const access = what
    ? what[0].toLowerCase() + what.slice(1)
    : `use ${size} permissions`;
  const tree = new StageTree();
  tree.apply({
    set: {
      stage: { type: "stage", title: "Asks for access", place: "shell" },
      question: {
        type: "text",
        label: `Allow it to ${access}${sharing ? " and share that" : ""}?`,
        order: 1,
      },
      review: { type: "button", label: "Review", order: 2 },
    },
  });
  return {
    address,
    agent,
    created,
    request: { scope, id },
    revision: 0,
    tree,
    typed: new Map(),
    position: 0,
  };
}

/**
 * Follows the Stages of this workspace. The ones on the grid are drawn by an
 * application of their own, which gets what changed through `news`. The Shell
 * draws the others as cards, next to what else waits for the user. An agent
 * sends only elements, so a card can never look like another application.
 */
export async function startStages(
  host,
  link,
  repaint,
  { requests, nameOf, review, lost = () => false },
) {
  const { alias, session } = link;
  const stages = new Map();
  const tables = new Map();
  const cards = new Map();
  // What the application that draws the grid has, and what it does not have yet.
  let drawer,
    fed = new Map(),
    queue = [];
  // Stages without a free place in the World, and the floors of the others.
  const crowded = new Set();
  const arriving = new Map();
  const floors = new Map();
  // The ones that the server has not mentioned since the link was lost.
  let unseen = new Set();
  // How the user answered a card, by the Stage. It is told once.
  const given = new Map();
  let editing,
    front,
    asking,
    // Whether the cards that wait are unfolded. A new one unfolds them.
    open = false;

  const onGrid = (stage) =>
    !stage.request &&
    !stage.hidden &&
    stage.tree.stage.place !== "shell" &&
    !crowded.has(stage.address);
  // One that could not be drawn waits for its next change. Its floor is empty
  // meanwhile, and the Shell says why on a card.
  const standing = (stage) => onGrid(stage) && !stage.failed;
  const feeds = (stage) =>
    onGrid(stage) && (!stage.failed || fed.has(stage.address));

  function apply({ stage: head, gone, all, whole, more, set, remove }) {
    // That was everything. The others were closed while the link was lost.
    if (all) {
      for (const name of unseen) apply({ gone: name });
      unseen.clear();
      return;
    }
    if (gone) {
      stages.delete(gone);
      arriving.delete(gone);
      // It may have made room for the others.
      crowded.clear();
      for (const key of tables.keys())
        if (key.startsWith(`${gone}#`)) tables.delete(key);
      // The answer to this one is still told. Nobody asks for the others.
      for (const name of given.keys())
        if (name !== gone && !stages.has(name)) given.delete(name);
      if (editing?.stage === gone) editing = undefined;
      if (front === gone) front = undefined;
      return;
    }
    const { address } = head;
    const parts = arriving.get(address) ?? [];
    parts.push({
      whole,
      set,
      remove,
      heard: head.heard ?? [],
      fresh: head.fresh ?? {},
      presses: head.presses ?? {},
    });
    // The rest is on its way.
    if (more) return arriving.set(address, parts);
    arriving.delete(address);
    unseen.delete(address);
    const old = stages.get(address);
    const stage = old ?? {
      tree: new StageTree(),
      typed: new Map(),
      refused: new Set(),
      own: new Map(),
      position: 0,
    };
    const gathered = (name) =>
      Object.fromEntries(parts.flatMap((part) => Object.entries(part[name])));
    const presses = gathered("presses");
    // After a lost link all of it comes again, also when nothing is new.
    if (parts[0].whole && old?.revision === head.revision) {
      // The tree is unchanged, but listeners and live data can be new.
      for (const part of parts) {
        part.whole = false;
        part.set = part.remove = undefined;
      }
    }
    const fields = (id) => JSON.stringify(stage.tree.get(id));
    const typed = new Map(
      [...stage.typed.keys()].map((id) => [id, fields(id)]),
    );
    for (const part of parts) {
      stage.tree.apply(part);
      // What was typed has arrived, or something else has.
      for (const id of Object.keys(part.set ?? {}))
        if (
          (editing?.stage !== address || editing.element !== id) &&
          typed.get(id) !== fields(id)
        )
          stage.typed.delete(id);
    }
    for (const id of stage.typed.keys())
      if (stage.tree.get(id)?.type !== "input") stage.typed.delete(id);
    stage.nodes = undefined;
    const asked = question(stage.tree);
    const changed = stage.asked !== asked;
    if (changed) given.delete(address);
    const back = old?.hidden && !head.hidden;
    // This is newer than the answer to a press, or it knows the press itself.
    // An older one must not let a control up that has just been pressed.
    for (const [control, own] of stage.own)
      if (
        presses[control]?.id === own.id ||
        head.news >= own.news ||
        (changed && own.state !== "held")
      )
        stage.own.delete(control);
    // A card leaves with its result. Show that as long as light takes to pass.
    const finished = Object.entries(presses).some(
      ([control, { state }]) =>
        state === "done" && old?.presses?.[control]?.state !== "done",
    );
    if (old && !old.hidden && head.hidden && finished) {
      const ms = 1000 * seconds.pass;
      stage.until = performance.now() + ms;
      setTimeout(repaint, ms + 50);
    }
    Object.assign(stage, head, {
      heard: parts.flatMap((part) => part.heard),
      fresh: gathered("fresh"),
      presses,
      asked,
      // It stays while an agent goes on, or nobody could read it.
      error: head.refusal?.text,
      failed: undefined,
      changedAt: changed ? performance.now() : stage.changedAt,
      // Counts what the user has to look at again before a press counts.
      version: (stage.version ?? 0) + (changed ? 1 : 0),
    });
    stages.set(address, stage);
    if (!old || back) front = address;
    if (!onGrid(stage) && !stage.hidden && (changed || back)) {
      asking = true;
      if (waits(stage)) open = true;
    }
    if (
      editing?.stage === address &&
      stage.tree.get(editing.element)?.type !== "input"
    )
      editing = undefined;
    if (onGrid(stage) && fed.has(address)) tell(stage, parts);
  }

  function tell(stage, parts) {
    const { address, revision, at, waiting, refusal, near, own } = stage;
    fed.set(address, near);
    parts.forEach(({ heard, fresh, presses, ...part }, i) => {
      const more = i < parts.length - 1;
      const head = { address, heard, fresh, presses };
      if (!more)
        Object.assign(head, {
          revision,
          at,
          waiting,
          refusal,
          lost: lost(),
          presses: pressesOf({ presses, own }),
        });
      queue.push({
        type: "stage.show",
        payload: { ...part, stage: head, more },
      });
    });
  }
  // A new drawer gets the whole tree even if the server sent only a delta, and
  // one that has it gets only what else is said about the Stage. Count each key
  // with its fields. A listener, press, page version or refusal occupies space
  // in the same message as the elements.
  function everything(stage, whole = true) {
    const { tree, heard, fresh, presses, refusal, own } = stage;
    const elements = whole
      ? [{ ...tree.stage, id: "stage" }, ...tree.all()]
      : [];
    const items = [
      ...elements.map(({ id, ...fields }) => ["set", id, fields]),
      ...heard.map((item) => ["heard", item]),
      ...Object.entries(fresh).map(([id, count]) => ["fresh", id, count]),
      ...Object.entries(presses).map(([id, press]) => ["presses", id, press]),
      // Reserve space in the last part. tell adds these there.
      ["rest", refusal, pressesOf({ own })],
    ];
    return messageParts(items).map((part, i) => {
      const heard = [];
      const lists = {
        set: Object.create(null),
        fresh: Object.create(null),
        presses: Object.create(null),
      };
      for (const [kind, id, value] of part) {
        if (kind === "heard") heard.push(id);
        else if (kind !== "rest") lists[kind][id] = value;
      }
      return { whole: whole && !i, heard, ...lists };
    });
  }

  const address = `${host.namespace}/stages`;
  const entry = host.register(
    address,
    {
      actorType: "stage-screen",
      description: "Private updates to the Stages this screen draws",
      messages: {
        "stages.changed": incoming("Add, change or remove one Stage"),
      },
    },
    async (request) => {
      if (
        request.from.id !== session.stageSource ||
        request.from.address !== `${alias}/session`
      )
        throw Error("Unexpected Stage source");
      apply(request.message.payload);
      repaint();
    },
    false,
  );
  const record = host.core({ op: "description", address });
  const server = link.call;
  if (session.stageSource) {
    const grant = await role(host, "stages", record, ["stages.changed"]);
    await host.call(`${host.namespace}/_auth`, "auth.roles.assign", {
      ...grant,
      subject: session.stageSource,
    });
    await link.follow(() => {
      unseen = new Set(stages.keys());
      arriving.clear();
      return server("stages.open", { callbackId: entry.actor.id });
    });
  }

  /** Every Stage that is there, and everything else that waits. */
  function all() {
    const current = requests();
    for (const address of cards.keys())
      if (!current.some((r) => r.address === address)) cards.delete(address);
    for (const request of current)
      if (!cards.has(request.address)) {
        cards.set(request.address, requestCard(request));
        open = true;
      }
    return [...stages.values(), ...cards.values()]
      .filter((s) => !s.hidden || s.until > performance.now())
      .sort((a, b) => a.created - b.created);
  }
  const titleOf = (stage) => String(stage.tree.stage.title ?? "");
  function waiting() {
    const list = all().filter(waits);
    if (!list.length) open = false;
    return list.map((stage) => ({
      agent: stage.agent,
      title: titleOf(stage),
      request: stage.request,
    }));
  }

  // The host answers with a sentence for the user.
  const sentence = (error) =>
    undecided(error)
      ? "The connection was lost. This may not have arrived."
      : reasonOf(error);
  /** Why something did not work, on the Stage where it was tried. */
  function say(address, error) {
    const stage = stages.get(address);
    if (!stage) return;
    const text = sentence(error);
    stage.error = text;
    if (fed.has(address))
      queue.push({ type: "stage.said", payload: { stage: address, text } });
    repaint();
  }
  /** This Stage could not be drawn. The others are not affected. */
  function fail(address, error) {
    const stage = stages.get(address);
    if (!stage) return;
    if (!stage.failed) front = address;
    stage.failed = reasonOf(error);
    console.warn(`Could not draw ${address}:`, stage.failed);
  }
  /** What this screen alone knows about a press, until the server says more. */
  function note(stage, control, press) {
    if (press) stage.own.set(control, press);
    else stage.own.delete(control);
    stage.nodes = undefined;
    if (fed.has(stage.address)) tell(stage, everything(stage, false));
    repaint();
  }
  /** Tell the server what the user did. One thing after the other. */
  let work = Promise.resolve();
  function act(address, { event, revision, id, value }) {
    const stage = stages.get(address);
    if (!stage) return;
    if (event === "close") {
      server("stages.close", { stage: address }).catch((error) =>
        say(address, error),
      );
      return;
    }
    const final = event === "press" || event === "choose";
    const did = { id, event, value };
    const order = settles(stage.tree, did);
    // One order at a time, until the server has it.
    const sending = [...stage.own.values()].some((p) => p.state === "held");
    const early = final && performance.now() - stage.changedAt < settle;
    if (
      early ||
      (order && (sending || stage.hidden)) ||
      repeats(stage.tree, pressesOf(stage), did)
    ) {
      // What drew the Stage has already let its control down.
      if (fed.has(address)) tell(stage, everything(stage, false));
      if (early) say(address, "This just changed. Check it and try again.");
      repaint();
      return;
    }
    // It is down from now on. Its name lets the server see a second one, and
    // lets this screen find it in what the server says about all of them.
    const press = order ? crypto.randomUUID() : undefined;
    for (const [control, own] of stage.own)
      if (own.state !== "held") stage.own.delete(control);
    if (press) {
      given.set(address, {});
      note(stage, id, {
        id: press,
        state: "held",
        ...(event === "choose" && { value }),
      });
    }
    const send = async (id, event, value, press) => {
      const body = { stage: address, revision, id, event, value };
      if (event === "type") stage.refused.add(id);
      const reply = await server("stages.act", { ...body, press });
      stage.refused.delete(id);
      return reply;
    };
    // The server's answer can be older or newer than what it sent meanwhile.
    const settled = (reply) => {
      if (!press || stage.own.get(id)?.id !== press) return;
      const known = !reply?.press || stage.news >= reply.news;
      note(stage, id, known ? undefined : { ...reply.press, news: reply.news });
    };
    work = work.then(async () => {
      try {
        // The agent must not take an answer without the text that was refused.
        if (event === "press")
          for (const id of stage.refused)
            if (stage.typed.has(id))
              await send(id, "type", stage.typed.get(id));
        settled(await send(id, event, value, press));
        if (final && stage.gone)
          say(address, `${nameOf(stage.agent)} has ended. This is saved.`);
        repaint();
      } catch (error) {
        // Refused or never sent is certain. A link that broke after that is not.
        const outcome = undecided(error)
          ? { state: "unknown" }
          : { state: "failed", reason: sentence(error) };
        given.delete(address);
        if (press && stage.own.get(id)?.id === press)
          note(stage, id, { ...stage.own.get(id), ...outcome });
        say(address, error);
      }
    });
  }

  function loadRows({ stage: address, element, offset }) {
    return server("stages.rows", { stage: address, element, offset }).catch(
      () => ({
        offset,
        rows: [],
        // The reason can name actors the user never heard of.
        error: "This data is not available right now.",
      }),
    );
  }
  function rowsOf(stage, element) {
    const key = `${stage.address}#${element.id}`;
    if (!tables.has(key)) tables.set(key, { offset: 0, rows: [] });
    const table = tables.get(key);
    const wanted = `${table.offset}/${stage.fresh?.[element.id] ?? 0}`;
    if (table.loaded !== wanted) {
      table.loaded = wanted;
      // The previous rows may belong to a different source or query.
      Object.assign(table, {
        rows: [],
        total: undefined,
        error: undefined,
        more: false,
      });
      void loadRows({
        stage: stage.address,
        element: element.id,
        offset: table.offset,
      }).then(({ rows, total, error }) => {
        // Only the newest request decides what is shown.
        if (table.loaded !== wanted) return;
        const more =
          total == null
            ? rows.length === pageOfRows
            : table.offset + rows.length < total;
        Object.assign(table, {
          rows,
          total: total ?? undefined,
          error,
          more,
        });
        repaint();
      });
    }
    return table;
  }

  // A card at the origin. `limit` is the tallest it may be.
  function draw(stage, width, limit, compact) {
    const scale = compact ? 1.3 : 1;
    const pad = 14;
    const inside = width - pad * 2;
    const parts = [],
      controls = [];
    const surface = { parts, controls, ink: palette, compact, scale };
    const text = (x, y, value, size, color, more) =>
      parts.push({ x, y, label: value, size, color, layer: 4, ...more });
    const cut = (value, size, space) => {
      const n = Math.max(1, Math.floor(space / (size * advance)));
      return value.length > n ? `${value.slice(0, n - 1)}…` : value;
    };
    const head = 50;
    const title = 17,
      small = 12;
    text(pad, 8, cut(titleOf(stage), title, inside - 34), title, palette.text, {
      bold: true,
    });
    const from = nameOf(stage.agent);
    text(
      pad,
      30,
      cut(stage.gone ? `${from} has ended` : from, small, inside - 34),
      small,
      stage.gone ? palette.text : palette.neutral,
    );
    // A request goes away with a decision, not before.
    if (!stage.request && !lost()) {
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
        tip: "Close",
      });
    }
    const active = editing?.stage === stage.address ? editing.element : null;
    // The frame is the Shell's own, so this can never look like the agent's.
    const content = stage.failed
      ? [
          {
            type: "text",
            id: "failed",
            label: "This could not be drawn.",
            tone: "error",
          },
          { type: "text", id: "reason", label: stage.failed },
        ]
      : stageContent(stage.tree, {
          heard: stage.heard,
          rows: (table) => rowsOf(stage, table),
          // The live editor sits on top of its field and shows its own text.
          typed: active ? new Map([...stage.typed, [active, ""]]) : stage.typed,
          flat: () => true,
          error: stage.error,
          presses: pressesOf(stage),
        }).content;
    const placeholder = takeHint(content, active);
    const body = drawScrolled(
      surface,
      { x: pad, y: head, width: inside, height: limit - head - pad },
      lost() ? content.map(resting) : content,
      { id: `card:${stage.address}`, position: stage.position },
    );
    stage.position = body.scroll?.position ?? 0;
    const field = controls.find((c) => c.action === `edit:${active}`);
    if (field) {
      field.editorLayer = 5;
      field.editor = {
        key: active,
        initial:
          stage.typed.get(active) ?? String(stage.tree.get(active).value ?? ""),
        placeholder,
        maxLength: 8192,
        submit: "next",
        label: String(stage.tree.get(active).label ?? ""),
        mode: "line",
      };
    }
    // Choices and rows already show what a tip would repeat. Only the reason of
    // a failed press is nowhere else.
    for (const c of controls)
      if (c.action !== "close" && c.press !== "failed") delete c.tip;
    const height = Math.ceil(head + body.height + pad);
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
    return { parts, controls, elements: body.elements, width, height };
  }
  /** The card of a Stage, or of the reason why there is none. */
  function cardOf(stage, ...size) {
    if (!stage.failed)
      try {
        return draw(stage, ...size);
      } catch (error) {
        fail(stage.address, error);
        if (editing?.stage === stage.address) editing = undefined;
      }
    return draw(stage, ...size);
  }
  /** What is on a Stage in words. Without them an assistant sees less. */
  function wordsOf(stage, drawn, focus) {
    if (stage.failed) return [];
    try {
      return stageNodes(stage.tree, drawn, focus, pressesOf(stage));
    } catch (error) {
      if (stage.silent !== stage.revision)
        console.warn(`Could not describe ${stage.address}:`, reasonOf(error));
      stage.silent = stage.revision;
      return [];
    }
  }
  // Nothing can be pressed while an answer has no way to its agent.
  const resting = (e) => ({
    ...e,
    disabled: true,
    ...(e.children && { children: e.children.map(resting) }),
  });
  /** What to type here, which the live editor shows in place of its field. */
  function takeHint(content, active) {
    for (const e of content) {
      if (e.id === active) {
        const { placeholder = "" } = e;
        e.placeholder = "";
        return placeholder;
      }
      const inside = e.children && takeHint(e.children, active);
      if (inside) return inside;
    }
    return "";
  }

  // Only a title. Pressing it opens the card instead of the one that is open,
  // or turns to the Stage on the grid.
  function fold(stage, width) {
    const height = 40;
    const label = titleOf(stage).slice(0, Math.floor((width - 56) / 8.1));
    return {
      width,
      height,
      elements: [],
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
          finish: standing(stage) ? "sendIcon" : "expandIcon",
        },
      ],
      controls: [{ x: 0, y: 0, width, height, action: "front" }],
    };
  }

  // Join a card to the element it is about with one bent line.
  function connect(card, rect) {
    const line = { color: palette.text, alpha: 0.8, layer: 0 };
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
   * Place every card on this frame. `locate` finds the element that a card is
   * about, while that element is in view.
   */
  function place({ width, height }, overlay, locate) {
    // On the grid, a Stage only needs a line here while it waits.
    const list = all().filter((s) => !standing(s) || (open && waits(s)));
    if (!list.length) return { parts: [], controls: [], list: [] };
    const compact = width < 680;
    const edge = compact ? 12 : Math.min(28, Math.round(width * 0.021));
    const w = Math.min(width - edge * 2, compact ? 520 : 340);
    const left = width - edge - w;
    const beside = (c) => c.x < left + w && c.x + c.width > left;
    const { controls } = overlay;
    const top =
      8 +
      Math.max(
        52,
        // The line with the names of who reads stays free.
        overlay.signs ?? 0,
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

    const stack = [];
    for (const stage of list) {
      if (standing(stage)) {
        stack.push({ stage, full: fold(stage, w) });
        continue;
      }
      const rect = !compact && stage.near ? locate(stage.near) : undefined;
      if (!rect && !open && waits(stage) && !stage.failed) continue;
      const full = cardOf(stage, w, limit, compact);
      if (!rect) {
        stack.push({ stage, full });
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
      placed.push({ stage, card: shift(full, spot.x, spot.y), rect });
    }
    // Open the newest card, then as many of the others as fit.
    const gap = 8;
    const chosen = stack.find((c) => c.stage.address === front);
    const unfolded = new Set([chosen ?? stack.at(-1)]);
    let used = stack.reduce((sum) => sum + 40 + gap, 0);
    for (const item of [...unfolded, ...stack]) {
      if (!item) continue;
      const extra = item.full.height - 40;
      if (!unfolded.has(item) && used + extra > bottom - top) continue;
      if (unfolded.has(item) && item.counted) continue;
      item.counted = true;
      unfolded.add(item);
      used += extra;
    }
    let y = compact ? Math.max(top, bottom - used + gap) : top;
    for (const item of stack) {
      const card = unfolded.has(item) ? item.full : fold(item.stage, w);
      if (y + card.height > height - 4) break;
      placed.push({ stage: item.stage, card: shift(card, left, y) });
      y += card.height + gap;
    }
    return {
      parts: placed.flatMap(({ stage, card, rect }) =>
        [...(rect ? connect(card, rect) : []), ...card.parts].map((part) => ({
          ...part,
          group: `card:${stage.address}`,
        })),
      ),
      controls: placed.flatMap(({ stage, card }) =>
        card.controls.map((c) => ({
          ...c,
          overlay: true,
          stage: stage.address,
          version: stage.version,
          seen: stage.revision,
        })),
      ),
      // An assistant can read questions, but not what others want to do. What
      // has a floor is read there, also when that is empty after an error.
      list: placed
        .filter(
          ({ stage }) =>
            !stage.request &&
            (!onGrid(stage) || (stage.failed && !floors.has(stage.address))),
        )
        .map(({ stage, card: { x, y, width, height, elements } }) => ({
          address: stage.address,
          title: titleOf(stage),
          agent: stage.agent,
          failed: !!stage.failed,
          rect: { x, y, width, height },
          elements: wordsOf(stage, elements),
        })),
    };
  }

  // Text goes to the Stage when the user leaves its field.
  function commit() {
    if (!editing) return;
    const { stage: name, element } = editing;
    editing = undefined;
    const stage = stages.get(name);
    const value = stage?.typed.get(element);
    if (value === undefined) return;
    if (value === String(stage.tree.get(element)?.value ?? ""))
      stage.typed.delete(element);
    else
      act(name, {
        event: "type",
        revision: stage.revision,
        id: element,
        value,
      });
  }

  /** A press on a card. Returns a Stage on the grid to turn to, if any. */
  function press({ stage: name, action, seen }) {
    if (cards.has(name)) {
      if (action.startsWith("press:")) review(cards.get(name).request);
      else if (action === "front") front = name;
      return;
    }
    const stage = stages.get(name);
    if (!stage) return;
    if (action === "front" && standing(stage)) {
      open = false;
      return name;
    }
    if (action !== `edit:${editing?.element}`) commit();
    if (action === "close") {
      given.set(name, { no: true });
      act(name, { event: "close" });
    } else if (action === "front") front = name;
    else {
      const did = pressed(stage.tree, action);
      if (!did) return;
      if (did.edit) editing = { stage: name, element: did.edit };
      else if (did.rows) {
        const table = tables.get(`${name}#${did.rows}`);
        const step = did.next ? pageOfRows : -pageOfRows;
        if (table) table.offset = Math.max(0, table.offset + step);
      } else act(name, { ...did.act, revision: seen });
    }
  }

  const ofFloor = (floor) => {
    const found = [...floors].find(([, at]) => at === floor);
    return found && stages.get(found[0]);
  };

  return {
    cards: place,
    waiting,
    /** What waits and has no floor of its own. The one of its agent shows it. */
    asking: () =>
      all()
        .filter((stage) => waits(stage) && !onGrid(stage))
        .map(({ address, agent }) => ({ id: address, agent })),
    /** How the user answered a card that does not wait any more, if so. */
    answered(address) {
      const answer = given.get(address);
      given.delete(address);
      return answer;
    },
    /** The screen has opened. What is there by now was there before. */
    opened() {
      for (const stage of stages.values()) stage.restored = true;
    },
    get open() {
      return open;
    },
    toggle() {
      open = !open;
      if (!open) commit();
    },
    press,
    act,
    repaint,
    scroll({ id, position, delta = 0 }) {
      const stage = stages.get(id.slice("card:".length));
      if (stage) stage.position = (position ?? stage.position) + delta;
    },
    /** Whether a question arrived or changed since the last call. */
    takeAsked() {
      const was = asking;
      asking = false;
      return was;
    },
    get editing() {
      return editing;
    },
    stopEditing: commit,
    /** Text from the live editor, in the order it was typed. */
    draft({ stage: name, element, value }) {
      const stage = stages.get(name);
      if (!stage || typeof value !== "string") return;
      stage.typed.set(element, value);
      if (editing?.stage !== name || editing.element !== element) repaint();
    },
    /** Enter moves to the next empty field, then sends. */
    next({ stage: name, key }) {
      const stage = stages.get(name);
      if (!stage || editing?.stage !== name) return;
      const following = nextInput(stage.tree, key);
      commit();
      if (following && !stage.typed.get(following))
        editing = { stage: name, element: following };
      else if (sends(stage.tree))
        act(name, { id: "stage", event: "press", revision: stage.revision });
    },

    /** The user turned away from this floor. */
    left(floor) {
      const stage = ofFloor(floor);
      if (!stage || !fed.has(stage.address)) return;
      queue.push({ type: "stage.left", payload: { stage: stage.address } });
      repaint();
    },
    /** The connection was lost, or it is back. */
    turned() {
      for (const address of fed.keys()) {
        const stage = stages.get(address);
        if (stage) tell(stage, everything(stage, false));
      }
    },
    /** Whether any Stage stands on the grid, or stood there a moment ago. */
    get busy() {
      return (
        queue.length > 0 ||
        [...stages.values()].some((s) => feeds(s) !== fed.has(s.address)) ||
        [...fed.keys()].some((name) => !stages.has(name))
      );
    },
    /**
     * What the application that draws the grid has to know, in order. `place`
     * says where a new Stage can stand and which floor its agent has.
     */
    news(id, place) {
      if (id !== drawer) {
        drawer = id;
        fed = new Map();
        queue = [];
        floors.clear();
      }
      for (const name of [...fed.keys()]) {
        const stage = stages.get(name);
        if (stage && feeds(stage)) continue;
        fed.delete(name);
        floors.delete(name);
        queue.push({ type: "stage.show", payload: { gone: name } });
      }
      for (const stage of all())
        if (feeds(stage) && !fed.has(stage.address)) {
          tell(stage, everything(stage));
          queue.at(-1).payload.stage = {
            ...queue.at(-1).payload.stage,
            ...place(stage),
            restored: stage.restored === true,
          };
          stage.restored = false;
        }
      const news = queue;
      queue = [];
      return news;
    },
    /** That application did not get all of this Stage, so it has none of it. */
    refused(name, error) {
      fail(name, error);
      fed.delete(name);
      floors.delete(name);
    },
    /** That application does not work. The next change starts it again. */
    lost(error) {
      for (const stage of stages.values())
        if (onGrid(stage)) fail(stage.address, error);
      drawer = undefined;
      fed = new Map();
      queue = [];
      floors.clear();
    },
    /** What that application drew, and the data it still needs. */
    drew({ surfaces = [], crowded: full = [], wanted = [], failed = [] }) {
      for (const { stage: name, address } of surfaces) {
        const stage = stages.get(name);
        if (!stage) continue;
        floors.set(name, address);
        if (!failed.some((f) => f.stage === name)) stage.failed = undefined;
      }
      for (const { stage, text } of failed) fail(stage, text);
      for (const name of full) {
        crowded.add(name);
        open = true;
      }
      for (const table of wanted)
        void loadRows(table).then((page) => {
          queue.push({ type: "stage.rows", payload: { ...table, ...page } });
          repaint();
        });
      if (full.length) repaint();
    },
    /** The floor of a Stage, by its address. */
    floorOf: (name) => floors.get(name),
    /** The Stage on a floor, for the lists and the text view of the Shell. */
    at(floor) {
      const stage = ofFloor(floor);
      return (
        stage && {
          address: stage.address,
          title: titleOf(stage),
          agent: stage.agent,
          failed: !!stage.failed,
        }
      );
    },
    describe(floor, surface) {
      const stage = ofFloor(floor);
      if (!stage) return;
      const drawn = surface?.planes?.[0]?.elements ?? [];
      if (stage.nodes?.drawn !== drawn)
        stage.nodes = {
          drawn,
          list: wordsOf(stage, drawn, surface?.focus),
        };
      return stage.nodes.list;
    },
    /** The user put it somewhere else. */
    moved(floor, { x, z }) {
      const stage = ofFloor(floor);
      if (!stage) return;
      stage.at = [x, z];
      server("stages.move", { stage: stage.address, x, z }).catch((error) =>
        console.warn("Could not keep the place of a Stage", error),
      );
    },
  };
}
