import assert from "node:assert/strict";
import test from "node:test";

import { LockedError } from "../../src/errors.mjs";
import { createFrameSource } from "../../src/gate/frames.mjs";

/**
 * @param {() => Promise<Buffer>} screenshot
 * @returns {import("../../src/gate/engine/types.mjs").Session}
 */
function session(screenshot) {
  return /** @type {import("../../src/gate/engine/types.mjs").Session} */ ({
    engine: "fake",
    fingerprint: null,
    goto: async () => {},
    back: async () => {},
    screenshot,
    text: async () => "",
    click: async () => {},
    type: async () => {},
    press: async () => {},
    scroll: async () => {},
    currentUrl: () => "about:blank",
    storageState: async () => ({ cookies: [], origins: [] }),
    cookies: async () => [],
    onRequest: () => () => {},
    close: async () => {},
  });
}

test("locked (no session) fails with LockedError", async () => {
  const frames = createFrameSource({ getSession: () => null, now: () => 0 });
  await assert.rejects(frames.get(), LockedError);
});

test("frames are reused for 300 ms by default and refreshed after", async () => {
  let now = 1000;
  let shots = 0;
  const fake = session(async () => {
    shots += 1;
    return Buffer.from(`shot-${shots}`);
  });
  const frames = createFrameSource({ getSession: () => fake, now: () => now });
  const first = await frames.get();
  assert.equal(first.toString(), "shot-1");
  assert.equal(shots, 1);
  now += 299;
  const cached = await frames.get();
  assert.equal(cached, first, "same Buffer object from the cache");
  assert.equal(shots, 1);
  now += 1;
  const refreshed = await frames.get();
  assert.equal(refreshed.toString(), "shot-2");
  assert.equal(shots, 2);
});

test("concurrent callers share one in-flight screenshot", async () => {
  let release = () => {};
  let shots = 0;
  const gate = new Promise((resolve) => {
    release = () => resolve(Buffer.from("one-shot"));
  });
  const fake = session(async () => {
    shots += 1;
    return gate;
  });
  const frames = createFrameSource({ getSession: () => fake, now: () => 0 });
  const a = frames.get();
  const b = frames.get();
  release();
  const [first, second] = await Promise.all([a, b]);
  assert.equal(shots, 1);
  assert.equal(first.toString(), "one-shot");
  assert.equal(second, first);
});

test("clear drops the cached frame; the next call screenshots again", async () => {
  let shots = 0;
  const fake = session(async () => {
    shots += 1;
    return Buffer.from(`shot-${shots}`);
  });
  const frames = createFrameSource({ getSession: () => fake, now: () => 0 });
  await frames.get();
  frames.clear();
  const again = await frames.get();
  assert.equal(again.toString(), "shot-2");
});
