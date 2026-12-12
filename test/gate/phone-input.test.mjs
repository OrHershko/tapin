import assert from "node:assert/strict";
import test from "node:test";

import { createFrameSource } from "../../src/gate/frames.mjs";
import { TOKENS, call, startTestGate, unlockFixture } from "./support.mjs";

/**
 * @param {() => Promise<Buffer>} screenshot
 * @returns {import("../../src/gate/engine/types.mjs").Session}
 */
function session(screenshot) {
  return /** @type {import("../../src/gate/engine/types.mjs").Session} */ ({
    screenshot,
  });
}

test("invalidate makes the next frame a fresh screenshot even inside the reuse window", async () => {
  let shots = 0;
  const frames = createFrameSource({
    getSession: () => session(async () => Buffer.from(`shot-${++shots}`)),
    now: () => 1000,
  });
  assert.equal((await frames.get()).toString(), "shot-1");
  assert.equal((await frames.get()).toString(), "shot-1", "reused while nothing changed");
  frames.invalidate();
  assert.equal((await frames.get()).toString(), "shot-2");
});

test("a screenshot that started before invalidate is never cached as the current frame", async () => {
  /** @type {(() => void)[]} */
  const release = [];
  let shots = 0;
  const frames = createFrameSource({
    getSession: () =>
      session(async () => {
        const n = ++shots;
        await new Promise((resolve) => release.push(() => resolve(undefined)));
        return Buffer.from(`shot-${n}`);
      }),
    now: () => 1000,
  });
  const stale = frames.get(); // shot-1 starts: the page has not scrolled yet
  await new Promise((resolve) => setImmediate(resolve)); // shot-1 is in flight
  frames.invalidate(); // the phone scrolled the page
  release[0]();
  assert.equal((await stale).toString(), "shot-1", "the waiting caller still gets its answer");
  const fresh = frames.get();
  await new Promise((resolve) => setImmediate(resolve));
  release[1]();
  assert.equal((await fresh).toString(), "shot-2", "but it is not reused for the next request");
});

test("phone input invalidates the frame: the picture after a scroll is a new screenshot", async (t) => {
  const { gate, engine } = await startTestGate(t);
  await unlockFixture(gate, TOKENS);
  const shotsSoFar = () => engine.calls.filter((c) => c.method === "screenshot").length;
  await call(gate.port, TOKENS.phoneToken, "frame");
  const base = shotsSoFar();
  await call(gate.port, TOKENS.phoneToken, "frame");
  assert.equal(shotsSoFar(), base, "second frame inside the window is reused");
  /** @type {[string, Record<string, unknown>][]} */
  const inputs = [
    ["scroll", { dy: 40 }],
    ["tap", { x: 5, y: 6 }],
    ["key", { key: "Tab" }],
    ["type", { text: "a" }],
    ["back", {}],
  ];
  for (const [route, body] of inputs) {
    await call(gate.port, TOKENS.phoneToken, "frame");
    const before = shotsSoFar();
    await call(gate.port, TOKENS.phoneToken, route, { body });
    await call(gate.port, TOKENS.phoneToken, "frame");
    assert.equal(shotsSoFar(), before + 1, `a frame taken after ${route} is a fresh screenshot`);
  }
});

test("scroll moves the pointer to the finger position first, and defaults to the viewport centre", async (t) => {
  const { gate, engine } = await startTestGate(t);
  await unlockFixture(gate, TOKENS);
  const scrolls = () =>
    engine.calls.filter((c) => c.method === "scroll").map((c) => JSON.stringify(c.args));

  await call(gate.port, TOKENS.phoneToken, "scroll", { body: { dy: 40 } });
  await call(gate.port, TOKENS.phoneToken, "scroll", { body: { dy: -90, x: 100, y: 200 } });
  await call(gate.port, TOKENS.phoneToken, "scroll", { body: { dy: 5, x: 9999, y: -5 } });
  await call(gate.port, TOKENS.phoneToken, "scroll", { body: { dy: 7, x: "a", y: null } });
  assert.deepEqual(scrolls(), [
    '[0,40,{"x":215,"y":430}]',
    '[0,-90,{"x":100,"y":200}]',
    '[0,5,{"x":429,"y":0}]',
    '[0,7,{"x":215,"y":430}]',
  ]);
});
