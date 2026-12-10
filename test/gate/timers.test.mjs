import assert from "node:assert/strict";
import test from "node:test";

import { createTimers } from "../../src/gate/timers.mjs";
import { FakeScheduler } from "./support.mjs";

const MIN = 60_000;

/** @param {FakeScheduler} scheduler */
function counters(scheduler) {
  return {
    ttl: 0,
    idle: 0,
    unlock: 0,
    save: 0,
    /** @returns {import("../../src/gate/timers.mjs").Timers} */
    timers() {
      return createTimers({
        scheduler,
        ttlMs: 10 * MIN,
        idleMs: 2 * MIN,
        unlockMs: 5 * MIN,
        saveMs: 5 * MIN,
        onTtl: () => {
          this.ttl += 1;
        },
        onIdle: () => {
          this.idle += 1;
        },
        onUnlockExpired: () => {
          this.unlock += 1;
        },
        onSave: () => {
          this.save += 1;
        },
      });
    },
  };
}

test("TTL fires once after its deadline; start is idempotent", () => {
  const scheduler = new FakeScheduler();
  const c = counters(scheduler);
  const timers = c.timers();
  timers.start();
  timers.start();
  scheduler.advance(10 * MIN - 1);
  assert.equal(c.ttl, 0);
  scheduler.advance(1);
  assert.equal(c.ttl, 1);
  scheduler.advance(20 * MIN);
  assert.equal(c.ttl, 1, "TTL is a single shot");
});

test("idle fires after the deadline and touch resets it", () => {
  const scheduler = new FakeScheduler();
  const c = counters(scheduler);
  const timers = c.timers();
  timers.start();
  scheduler.advance(MIN);
  timers.touch();
  scheduler.advance(2 * MIN - 1);
  assert.equal(c.idle, 0, "touch moved the deadline");
  scheduler.advance(1);
  assert.equal(c.idle, 1);
});

test("idle does not fire after stop and stop is idempotent", () => {
  const scheduler = new FakeScheduler();
  const c = counters(scheduler);
  const timers = c.timers();
  timers.start();
  timers.stop();
  timers.stop();
  scheduler.advance(60 * MIN);
  assert.equal(c.idle, 0);
  assert.equal(c.ttl, 0);
  assert.equal(c.save, 0);
  assert.equal(scheduler.pending(), 0);
});

test("the unlock window is a hard stop that can be re-armed", () => {
  const scheduler = new FakeScheduler();
  const c = counters(scheduler);
  const timers = c.timers();
  timers.start();
  timers.startUnlockWindow();
  scheduler.advance(4 * MIN);
  timers.startUnlockWindow();
  scheduler.advance(4 * MIN);
  assert.equal(c.unlock, 0, "re-arming moved the deadline");
  scheduler.advance(MIN);
  assert.equal(c.unlock, 1);
});

test("the periodic save repeats while running and stops with stop", () => {
  const scheduler = new FakeScheduler();
  const c = counters(scheduler);
  const timers = c.timers();
  timers.start();
  scheduler.advance(15 * MIN);
  assert.equal(c.save, 3);
  timers.stop();
  scheduler.advance(30 * MIN);
  assert.equal(c.save, 3);
});

test("zero disables are supported by the timer service itself", () => {
  const scheduler = new FakeScheduler();
  const c = counters(scheduler);
  const timers = createTimers({
    scheduler,
    ttlMs: 0,
    idleMs: 0,
    unlockMs: 0,
    saveMs: 0,
    onTtl: () => {
      c.ttl += 1;
    },
    onIdle: () => {
      c.idle += 1;
    },
    onUnlockExpired: () => {
      c.unlock += 1;
    },
    onSave: () => {
      c.save += 1;
    },
  });
  timers.start();
  timers.touch();
  timers.startUnlockWindow();
  scheduler.advance(60 * MIN);
  assert.deepEqual([c.ttl, c.idle, c.unlock, c.save], [0, 0, 0, 0]);
});
