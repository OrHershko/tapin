import assert from "node:assert/strict";
import test from "node:test";

import { TOKENS, call, done, startTestGate, unlockFixture, FakeScheduler } from "./support.mjs";

const MIN = 60_000;

test("TTL from gate start stops the stack with reason ttl", async (t) => {
  const scheduler = new FakeScheduler();
  const stopped = /** @type {string[]} */ ([]);
  const { gate } = await startTestGate(t, {
    scheduler,
    config: { ttlMin: 1, idleMin: 10, unlockMin: 10 },
    onStopped: (reason) => stopped.push(reason),
  });
  scheduler.advance(MIN - 1);
  assert.equal(gate.closed, null);
  scheduler.advance(1);
  await gate.closed;
  assert.deepEqual(stopped, ["ttl"]);
});

test("status and frame polling do not keep the idle timer alive", async (t) => {
  const scheduler = new FakeScheduler();
  const stopped = /** @type {string[]} */ ([]);
  const { gate } = await startTestGate(t, {
    scheduler,
    config: { ttlMin: 10, idleMin: 1, unlockMin: 10 },
    onStopped: (reason) => stopped.push(reason),
  });
  scheduler.advance(30_000);
  assert.equal((await call(gate.port, TOKENS.phoneToken, "status")).status, 200);
  assert.equal((await call(gate.port, TOKENS.phoneToken, "frame")).status, 403);
  scheduler.advance(30_000);
  await gate.closed;
  assert.deepEqual(stopped, ["idle"]);
});

test("real phone actions refresh idle; unlock does not disable the idle timer", async (t) => {
  const scheduler = new FakeScheduler();
  const stopped = /** @type {string[]} */ ([]);
  const { gate } = await startTestGate(t, {
    scheduler,
    config: { ttlMin: 10, idleMin: 1, unlockMin: 10 },
    onStopped: (reason) => stopped.push(reason),
  });
  await unlockFixture(gate, TOKENS);
  scheduler.advance(50_000);
  assert.equal(
    (await call(gate.port, TOKENS.phoneToken, "type", { body: { text: "x" } })).status,
    200,
  );
  scheduler.advance(50_000);
  assert.equal(gate.closed, null, "tap moved the idle deadline");
  scheduler.advance(11_000);
  await gate.closed;
  assert.deepEqual(stopped, ["idle"]);
});

test("the unlock window is a hard stop even when the owner keeps acting", async (t) => {
  const scheduler = new FakeScheduler();
  const stopped = /** @type {string[]} */ ([]);
  const { gate } = await startTestGate(t, {
    scheduler,
    config: { ttlMin: 10, idleMin: 10, unlockMin: 1 },
    onStopped: (reason) => stopped.push(reason),
  });
  await unlockFixture(gate, TOKENS);
  scheduler.advance(50_000);
  await call(gate.port, TOKENS.phoneToken, "type", { body: { text: "x" } });
  scheduler.advance(10_000);
  await gate.closed;
  assert.deepEqual(stopped, ["unlock window over"]);
});

test("an agent call counts as a real action; status does not", async (t) => {
  const scheduler = new FakeScheduler();
  const { gate } = await startTestGate(t, {
    scheduler,
    config: { ttlMin: 10, idleMin: 1, unlockMin: 10 },
  });
  await unlockFixture(gate, TOKENS);
  await done(gate, TOKENS);
  scheduler.advance(50_000);
  await call(gate.port, TOKENS.agentToken, "snap");
  scheduler.advance(50_000);
  assert.equal(gate.closed, null);
  await call(gate.port, TOKENS.agentToken, "status");
  scheduler.advance(11_000);
  await gate.closed;
});
