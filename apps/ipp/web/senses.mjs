// What agents do with this screen and the voice, as the World shows it. The
// Shell knows what was read, what is pointed at and who speaks, and where that
// is. The World gets each only when it changes, see `Senses` in world/room.ts.
import { startAssistant } from "./assistant.ts";

const round = (n) => Math.round(n * 1000) / 1000;
const rounded = (at) => at.map(round);

/**
 * Rows of a panel that follow each other get one frame, like a passage of a
 * text. A frame for each would cross out what they say.
 */
export function joined(things) {
  const same = (a, b) => Math.abs(a - b) < 0.02;
  const found = [];
  for (const thing of things) {
    let one = thing;
    // It can close the gap between two that are there already.
    for (;;) {
      const at = found.findIndex(
        (other) =>
          one.side !== undefined &&
          other.area === one.area &&
          other.side === one.side &&
          same(other.low[0], one.low[0]) &&
          same(other.high[0], one.high[0]) &&
          same(other.high[2], one.high[2]) &&
          (same(other.low[1], one.high[1]) || same(other.high[1], one.low[1])),
      );
      if (at < 0) break;
      const [other] = found.splice(at, 1);
      const [low, high] = [Math.min, Math.max].map((pick, end) =>
        other[end ? "high" : "low"].map((n, i) =>
          pick(n, one[end ? "high" : "low"][i]),
        ),
      );
      one = { ...other, id: `${other.id} ${one.id}`, low, high };
    }
    found.push(one);
  }
  return found;
}

/**
 * `tell` sends one kind to the World. `voice` and `reading` can be missing, and
 * `find` gives what the server knows of an agent.
 */
export function worldSenses(tell, { view, voice, reading, find, repaint }) {
  const told = {
    reading: { marks: [] },
    pointing: { things: [] },
    resting: { panels: [] },
  };
  const assistant = startAssistant((value) => tell("assistant", value), {
    ...{ voice, find, repaint },
  });
  let seen,
    // What agents have read on a card of the Shell, which is not in the World.
    cards = [];
  function say(kind, value) {
    if (JSON.stringify(told[kind]) === JSON.stringify(value)) return;
    told[kind] = value;
    tell(kind, value);
  }

  function read() {
    if (!reading) return;
    const marks = view.traces(reading.given);
    say("reading", { marks: marks.filter((m) => m.area).map(placed) });
    const before = JSON.stringify(cards);
    cards = marks.filter((m) => m.rect);
    return before !== JSON.stringify(cards);
  }
  const placed = ({ low, high, ...mark }) => ({
    ...mark,
    ...(low && { low: rounded(low), high: rounded(high) }),
  });

  /** The floor of the agent at this address, if it has one on this screen. */
  function floorOf(reader) {
    // The voice stands where the agent is that it speaks for.
    const path = seen.agentOf(reader);
    const talks = voice?.partner && path?.startsWith("voice/");
    return talks || path === seen.front ? seen.chat?.address : undefined;
  }
  function point() {
    const things = joined(
      view
        .marks()
        .filter((m) => !m.card)
        .map(({ id, area, place }) => placed({ id, area, ...place })),
    );
    const from = things.length ? floorOf(view.by) : undefined;
    say("pointing", { ...(from && { from }), things });
  }

  return {
    /** The Shell has a new picture. `scene` says what is where in it. */
    update(scene) {
      seen = scene;
      read();
      point();
      assistant.update({
        ...scene,
        by: view.by && scene.agentOf(view.by),
        pointing: {
          things: told.pointing.things,
          cards: view.marks().filter((m) => m.card && m.visible),
        },
      });
      say("resting", { panels: scene.resting.map(placed) });
    },
    /** Something was read, or is no longer new. */
    read() {
      if (seen && read()) repaint();
    },
    /** Someone else has the turn. */
    turned() {
      if (seen) assistant.turned();
    },
    /** One of them got louder. */
    heard(level) {
      voice?.heard(level);
      assistant.heard(level);
      if (voice?.turn) tell("level", level);
    },
    get cards() {
      return cards;
    },
    /** The user points at this request in the Shell, or at none. */
    called: (id) => assistant.called(id),
    /** The light between the World and the Shell, for the overlay. */
    get lights() {
      return assistant.lights;
    },
    /** What the World knows now. */
    get told() {
      return { ...told, assistant: assistant.told };
    },
  };
}
