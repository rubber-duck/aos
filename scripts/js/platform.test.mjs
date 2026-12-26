import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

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
  assert.equal(context.__aosDelay(), null);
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
  assert.equal(context.__aosDelay(), 0);
  context.__aosDrain();
  assert.equal(count, 1);
  context.__aosDrain();
  assert.equal(count, 2);
});
test("worker wakes once per burst and native deadlines track queued work", async () => {
  const bursts = [];
  let now = 100;
  const context = {
    Date: { now: () => now },
    __aosWake: () => bursts.push(Array.from(context.__aosDrain(), (o) => o.op)),
  };
  runInNewContext(await readFile("runtime/js/actor.js", "utf8"), context);
  const timer = context.setTimeout(() => {}, 800);
  const earlier = context.setTimeout(() => {}, 50);
  now += 10;
  assert.equal(context.__aosDelay(), 40);
  context.clearTimeout(earlier);
  assert.equal(context.__aosDelay(), 790);
  const first = context.__aosHost.op("first");
  void context.__aosHost.op("second");
  assert.equal(context.__aosDelay(), 0);
  await Promise.resolve();
  assert.deepEqual(bursts, [["first", "second"]]);
  context.__aosComplete({ id: 1, value: true });
  assert.equal(await first, true);
  void context.__aosHost.op("third");
  await Promise.resolve();
  assert.deepEqual(bursts, [["first", "second"], ["third"]]);
  context.clearTimeout(timer);
  assert.equal(context.__aosDelay(), null);
});
