import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  fileIcon,
  folderIcon,
  names,
  symbolIcon,
} from "../../apps/ipp/editor/icons.ts";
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
  assert.equal(word(), 2);
  const em = word();
  assert.deepEqual([float(), float(), float()], [em, 0, 0]);
  const [glyphCount, mapped, ...more] = [word(), word(), word(), word()];
  assert.deepEqual(more, [0, 0]);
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

const files = {
  typescript: "editor.ts index.d.ts worker.mts",
  javascript: "app.js build.mjs old.cjs",
  component: "Panel.tsx cyber-glass.jsx App.vue",
  rust: "main.rs lib.rs",
  python: "report.py",
  code: "main.go main.c Main.java view.hpp",
  data: "biome.json events.jsonl app.webmanifest",
  settings:
    "rust-toolchain.toml check.yml .editorconfig .npmrc .env .prettierrc.json tsconfig.json vite.config.ts",
  markdown: "README.md AGENTS.md",
  text: "notes.txt",
  web: "index.html",
  styles: "site.css theme.scss",
  shell: "check.sh Makefile",
  test: "code-editor.test.mjs view.spec.ts test_report.py ring_test.go tests.rs",
  package: "package.json Cargo.toml go.mod",
  lock: "package-lock.json Cargo.lock yarn.lock",
  git: ".gitignore .gitattributes",
  picture: "photo.JPG logo.svg result.test.png",
  font: "mono.ippf mono.woff2",
  sound: "ring.wav",
  video: "intro.mp4",
  model: "robot.glb",
  shader: "ring.wgsl",
  database: "schema.sql",
  container: "Dockerfile Dockerfile.dev compose.yaml",
  licence: "LICENSE LICENSE-MIT licence.md",
  key: "server.pem id_ed25519",
  archive: "backup.tgz",
  binary: "runtime.wasm",
  file: "unknown data.xyz json wasm",
};
const symbols = {
  function: "function method constructor",
  class: "class struct",
  type: "interface type",
  enum: "enum",
  value: "const let var property getter setter",
  module: "module namespace",
  lines: "lines",
  file: "file",
};

test("a file has the icon of what it is for, then of its language", () => {
  for (const [icon, all] of Object.entries(files))
    for (const name of all.split(" "))
      for (const given of [name, name.toUpperCase(), `docs/a.b/${name}`])
        assert.equal(fileIcon(given), icon, given);
  for (const [icon, kinds] of Object.entries(symbols))
    for (const kind of kinds.split(" "))
      assert.equal(symbolIcon(kind), icon, kind);
  assert.equal(symbolIcon("something new"), "lines");
  assert.notEqual(folderIcon(true), folderIcon(false));
});

// Which of its 18 × 18 pixels the lines of an icon cover.
function pixels(loops, em) {
  const around = (x, y, [ax, ay], [bx, by]) => {
    if (ay > y === by > y) return 0;
    if (x > ax + ((y - ay) / (by - ay)) * (bx - ax)) return 0;
    return by > ay ? 1 : -1;
  };
  return Array.from({ length: 18 * 18 }, (_, i) => {
    const [x, y] = [i % 18, Math.floor(i / 18)].map(
      (n) => ((n + 0.5) * em) / 18,
    );
    let turns = 0;
    for (const loop of loops)
      for (let n = 1; n < loop.length; n++)
        turns += around(x, y, loop[n - 1], loop[n]);
    return turns !== 0;
  });
}

test("kinds in a tree differ by their shape, at the size they have there", () => {
  const { em, map } = characters(iconFont());
  const shapes = [...new Set(names)].map((name) => {
    const drawn = icons[`${name}Icon`];
    assert.ok(drawn, `${name} is not drawn`);
    return [name, pixels(map.get(drawn[0]).loops, em)];
  });
  for (const [i, [name, shape]] of shapes.entries()) {
    for (const [other, its] of shapes.slice(0, i)) {
      const apart = shape.filter((on, n) => on !== its[n]).length;
      assert.ok(apart > 8, `${name} and ${other}: ${apart} pixels`);
    }
  }
});
