import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
test("plain-engine UTF-8 primitives match Unicode replacement and fatal decoding", async () => {
  const context = {};
  runInNewContext(await readFile("runtime/js/actor.js", "utf8"), context);
  for (const value of ["AOS 🌍", "a\ud800b", "\ufeff\ufeffA", ""])
    assert.deepEqual(
      Array.from(new context.TextEncoder().encode(value)),
      Array.from(new TextEncoder().encode(value)),
    );
  for (const bytes of [
    [0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 65],
    [0xf0, 0x9f, 0x8c, 0x8d],
    [0xe0, 0x80, 0x80],
    [0xf0, 0x9f],
    [0xe2, 65],
    [],
  ]) {
    assert.equal(
      new context.TextDecoder().decode(new Uint8Array(bytes)),
      new TextDecoder().decode(new Uint8Array(bytes)),
    );
    if (bytes.some((b) => b >= 128) && [0xe0, 0xe2].includes(bytes[0]))
      assert.throws(() =>
        new context.TextDecoder("utf-8", { fatal: true }).decode(
          new Uint8Array(bytes),
        ),
      );
  }
});
test("native timer pump yields between recursive callbacks and respects cancellation", async () => {
  const context = {};
  runInNewContext(await readFile("runtime/js/actor.js", "utf8"), context);
  let count = 0;
  const callback = () => {
    count++;
    context.setTimeout(callback, 0);
  };
  context.setTimeout(callback, 0);
  const cancelled = context.setTimeout(() => {
    count += 100;
  }, 0);
  context.clearTimeout(cancelled);
  context.__aosDrain();
  assert.equal(count, 1);
  context.__aosDrain();
  assert.equal(count, 2);
});
