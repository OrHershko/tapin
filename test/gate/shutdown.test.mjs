import assert from "node:assert/strict";
import test from "node:test";

import { createFakeEngine, createPermissivePolicy } from "../../src/gate/engine/index.mjs";
import { createShutdown } from "../../src/gate/lifecycle.mjs";
import { createGateState, markUnlocked } from "../../src/gate/state.mjs";
import { createLogger } from "../../src/logger.mjs";
import { TOKENS, startTestGate, unlockFixture } from "./support.mjs";

/** @param {number} ms @returns {Promise<void>} */
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Build a shutdown whose save and browser close both never settle. */
async function hungShutdown() {
  const engine = createFakeEngine();
  const session = await engine.launch({ guard: createPermissivePolicy() });
  session.storageState = () => new Promise(() => {});
  session.close = () => new Promise(() => {});

  const state = createGateState();
  markUnlocked(state, {
    session,
    vaultKey: Buffer.alloc(32, 7),
    vaultSalt: Buffer.alloc(16, 8),
    baseState: { cookies: [], origins: [] },
    fingerprint: null,
    selected: ["alpha"],
    restored: 0,
    expiresAt: 1,
  });
  /** @type {string[]} */
  const logs = [];
  const logger = createLogger({ level: "debug", sink: (line) => logs.push(line) });
  let stopped = 0;
  const shutdown = createShutdown(state, logger, {
    timers: null,
    credentials: null,
    frames: /** @type {import("../../src/gate/frames.mjs").FrameSource} */ (
      /** @type {unknown} */ ({ clear: () => {} })
    ),
    server: null,
    saveVault: async () => {
      await session.storageState();
      return true;
    },
    onStopped: () => {
      stopped += 1;
    },
    shutdownTimeoutMs: 40,
  });
  return {
    shutdown,
    state,
    key: /** @type {Buffer} */ (state.vaultKey),
    logs,
    stopped: () => stopped,
  };
}

test("shutdown times out a hung save and close, still zeroes keys and emits stopped", async () => {
  const { shutdown, state, key, logs, stopped } = await hungShutdown();
  const started = Date.now();
  const outcome = await Promise.race([
    shutdown("test").then(() => "closed"),
    wait(1500).then(() => "hung"),
  ]);
  assert.equal(outcome, "closed", "shutdown must settle even when the engine never answers");
  assert.ok(Date.now() - started < 1200, "the injected timeout bounds shutdown");
  assert.equal(
    key.every((byte) => byte === 0),
    true,
    "the vault key is zeroed anyway",
  );
  assert.equal(state.vaultKey, null);
  assert.equal(state.session, null);
  assert.equal(stopped(), 1, "the stopped callback still fires");
  assert.equal(
    logs.some((line) => line.includes("timed out") && line.includes("vault save")),
    true,
    "the log names the save step",
  );
  assert.equal(
    logs.some((line) => line.includes("timed out") && line.includes("browser close")),
    true,
    "the log names the browser close step",
  );
});

test("gate.close settles with a real FakeEngine whose storageState and close hang", async (t) => {
  const stopped = /** @type {string[]} */ ([]);
  const { gate, engine, logs } = await startTestGate(t, {
    shutdownTimeoutMs: 40,
    onStopped: (reason) => stopped.push(reason),
  });
  await unlockFixture(gate, TOKENS);
  const session = /** @type {import("../../src/gate/engine/fake.mjs").FakeSession} */ (
    engine.lastSession
  );
  session.storageState = () => new Promise(() => {});
  session.close = () => new Promise(() => {});

  const started = Date.now();
  await gate.close("hung");
  assert.ok(Date.now() - started < 1500, "close() is bounded by the injected timeout");
  assert.deepEqual(stopped, ["hung"], "the stopped event still fires");
  assert.equal(
    logs.some((line) => line.includes("timed out") && line.includes("vault save")),
    true,
  );
  assert.equal(
    logs.some((line) => line.includes("timed out") && line.includes("browser close")),
    true,
  );
});
