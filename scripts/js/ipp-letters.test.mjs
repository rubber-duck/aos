import assert from "node:assert/strict";
import { test } from "node:test";
import {
  codeAdvance,
  cut,
  lengthIn,
  widthOf,
  wrap,
} from "../../packages/ipp/letters.ts";

const size = 20;
const faces = ["text", "name", "label", "code"];
const words =
  "Čovjek je pitao agenta za office files, AVATAR and To-do lists: 1,024 of them.";

test("each face has widths of its own", () => {
  const width = (text, face) => widthOf(text, { size, face });
  assert.equal(width("iiii", "code"), width("MMMM", "code"));
  assert.ok(width("iiii", "text") < width("MMMM", "text") / 2);
  assert.ok(width(words, "text") < width(words, "name"));
  // AOS writes the capitals of a label itself.
  assert.equal(width("Send", "label"), width("SEND", "name"));
  assert.ok(width("Send", "label") > width("Send", "name"));
  // Numbers stand below each other.
  for (const face of faces)
    assert.equal(width("111", face), width("808", face));
  // Letters move closer to each other where the font says so.
  assert.ok(width("To", "text") < width("T", "text") + width("o", "text"));
  assert.ok(
    Math.abs(width("x".repeat(9), "code") - 9 * size * codeAdvance) < 1e-9,
  );
});

test("a text has the width of its widest line", () => {
  const letters = { size };
  assert.equal(widthOf("", letters), 0);
  assert.equal(
    widthOf(`Short\n${words}\r\nshort`, letters),
    widthOf(words, letters),
  );
});

test("a line is cut where its room ends", () => {
  for (const face of faces) {
    const letters = { size, face };
    const whole = widthOf(words, letters);
    assert.equal(cut(words, letters, whole), words);
    for (let space = 30; space < whole; space += 17) {
      const short = cut(words, letters, space);
      assert.ok(short.endsWith("…"), short);
      assert.ok(widthOf(short, letters) <= space, `${face} ${space} ${short}`);
      // One more letter would not have had room.
      const more = `${words.slice(0, short.length)}…`;
      assert.ok(
        widthOf(more, letters) > space || /\s…$/.test(more),
        `${face} ${space} ${more}`,
      );
    }
  }
});

test("lines are as full as they can be and lose no word", () => {
  for (const face of faces) {
    const letters = { size, face };
    for (const space of [90, 200, 333]) {
      const lines = wrap(words, letters, space);
      for (const [i, line] of lines.entries()) {
        assert.ok(widthOf(line, letters) <= space, `${face} ${line}`);
        const [next] = (lines[i + 1] ?? "").split(" ");
        if (next) assert.ok(widthOf(`${line} ${next}`, letters) > space, line);
      }
      const letter = (text) => text.replace(/\s/g, "");
      assert.equal(letter(lines.join("")), letter(words));
    }
  }
  assert.deepEqual(wrap("One\n\nTwo", { size }, 200), ["One", "", "Two"]);
});

test("a word without room breaks, and never inside a character", () => {
  const letters = { size };
  const lines = wrap("x".repeat(100), letters, 120);
  assert.equal(lines.join(""), "x".repeat(100));
  assert.ok(lines.every((line) => widthOf(line, letters) <= 120));
  const family = "👨‍👩‍👧";
  const room = widthOf(`a${family}`, letters);
  assert.equal(lengthIn(`a${family}b`, letters, room - 1), 1);
  assert.equal(lengthIn(`a${family}b`, letters, room), 1 + family.length);
  // A letter always gets a line, or nothing would ever end.
  assert.deepEqual(wrap("abc", letters, 1), ["a", "b", "c"]);
});

test("capitals can be more letters than the word they come from", () => {
  const letters = { size, face: "label" };
  assert.equal(
    lengthIn("Straße", letters, widthOf("Straße", letters)),
    "Straße".length,
  );
});
