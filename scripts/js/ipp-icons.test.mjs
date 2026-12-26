import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { iconFont, iconPaths, icons } from "../../apps/ipp/web/icons.mjs";

// Read a font of IPP back: the outlines of each character.
function characters(bytes) {
  const view = new DataView(bytes.buffer);
  let at = 4;
  const next = (get) => {
    const value = view[get](at, true);
    at += 4;
    return value;
  };
  const word = () => next("getUint32");
  const float = () => next("getFloat32");
  assert.equal(String.fromCharCode(...bytes.slice(0, 4)), "IPPF");
  assert.equal(word(), 1);
  const em = word();
  assert.deepEqual([float(), float(), float()], [em, 0, 0]);
  const [glyphCount, mapped, pairs] = [word(), word(), word()];
  assert.equal(pairs, 0);
  const glyphs = Array.from({ length: glyphCount }, () => {
    const [, , ...bounds] = Array.from({ length: 6 }, float);
    const loops = Array.from({ length: word() }, () => {
      const loop = [[float(), float()]];
      for (let n = word(); n; n--) {
        assert.equal(word(), 0);
        loop.push([float(), float()]);
      }
      assert.deepEqual(loop.at(-1), loop[0]);
      return loop;
    });
    return { bounds, loops };
  });
  const map = new Map(
    Array.from({ length: mapped }, () => [
      String.fromCodePoint(word()),
      glyphs[word()],
    ]),
  );
  assert.equal(at, bytes.length);
  return { em, map };
}

test("every icon is in the font and stays inside its square", () => {
  const { em, map } = characters(iconFont());
  for (const [name, parts] of Object.entries(icons))
    for (const part of parts) {
      const { bounds, loops } = map.get(part);
      assert.ok(loops.length, name);
      for (const edge of bounds) assert.ok(edge >= 0 && edge <= em, name);
    }
});

test("the sign-in page shows the same arrow as the Shell", async () => {
  const page = await readFile("apps/ipp/web/login.html", "utf8");
  const [, path] = page.match(/<path\s+d="([^"]+)"/);
  assert.equal(path, iconPaths("send")[0]);
});
