import assert from "node:assert/strict";
import test from "node:test";

import {
  agentOpen,
  createGateState,
  markDone,
  markLogin,
  markPair,
  markUnlocked,
  setSelection,
  statusPayload,
  wireState,
  zeroKeys,
} from "../../src/gate/state.mjs";

/** @returns {import("../../src/gate/state.mjs").GateState} */
function state() {
  return createGateState();
}

/** @returns {import("../../src/gate/engine/types.mjs").Session} */
function session() {
  return /** @type {import("../../src/gate/engine/types.mjs").Session} */ ({
    engine: "fake",
    fingerprint: null,
    goto: async () => {},
    back: async () => {},
    screenshot: async () => Buffer.alloc(0),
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

test("a fresh state is locked with no selection, key or browser", () => {
  const gate = state();
  assert.equal(gate.phase, "locked");
  assert.equal(gate.unlocking, false);
  assert.deepEqual(gate.selected, []);
  assert.equal(gate.session, null);
  assert.equal(gate.vaultKey, null);
  assert.equal(gate.vaultSalt, null);
  assert.equal(gate.baseState, null);
  assert.equal(gate.fingerprint, null);
  assert.equal(gate.doneCount, 0);
  assert.equal(gate.doneAt, null);
  assert.equal(gate.loggedIn, false);
  assert.equal(gate.agentGate, false);
  assert.equal(gate.doneOnce, false);
  assert.equal(gate.taps, 0);
  assert.equal(gate.pairGen, 0);
  assert.equal(gate.closing, false);
  assert.equal(wireState(gate), "locked");
  assert.equal(agentOpen(gate), false);
});

test("setSelection copies the array; markUnlocked commits fields but never opens on restore", () => {
  const gate = state();
  const sites = ["alpha"];
  setSelection(gate, sites);
  sites.push("beta");
  assert.deepEqual(gate.selected, ["alpha"], "caller cannot mutate the window selection");

  const key = Buffer.alloc(32, 7);
  const salt = Buffer.alloc(16, 9);
  const fake = session();
  markUnlocked(gate, {
    session: fake,
    vaultKey: key,
    vaultSalt: salt,
    baseState: { cookies: [], origins: [] },
    fingerprint: { navigator: { userAgent: "Firefox/1" }, screen: {} },
    selected: ["alpha"],
    restored: 2,
    expiresAt: 12345,
  });
  assert.equal(gate.phase, "unlocked");
  assert.equal(gate.unlocking, false);
  assert.equal(gate.session, fake);
  assert.equal(gate.vaultKey, key);
  assert.equal(gate.vaultSalt, salt);
  const fingerprint = /** @type {{ navigator: { userAgent: string } }} */ (gate.fingerprint);
  assert.equal(fingerprint.navigator.userAgent, "Firefox/1");
  assert.equal(gate.agentGate, false, "restored cookies do not open agent routes");
  assert.equal(gate.loggedIn, true, "loggedIn still reports the restored session");
  assert.equal(gate.doneOnce, true);
  assert.equal(gate.expiresAt, 12345);
  assert.deepEqual(gate.selected, ["alpha"]);
  assert.equal(wireState(gate), "unlocked");
  assert.equal(agentOpen(gate), false);
});

test("no restored cookies means unlocked but agent routes stay shut until Done", () => {
  const gate = state();
  markUnlocked(gate, {
    session: session(),
    vaultKey: Buffer.alloc(32),
    vaultSalt: Buffer.alloc(16),
    baseState: { cookies: [], origins: [] },
    fingerprint: null,
    selected: ["alpha"],
    restored: 0,
    expiresAt: 1,
  });
  assert.equal(gate.agentGate, false);
  assert.equal(gate.loggedIn, false);
  assert.equal(agentOpen(gate), false);
});

test("Done only opens the agent routes and records the count/time", () => {
  const gate = state();
  gate.phase = "unlocked";
  markDone(gate, 1_700_000_000_000);
  assert.equal(gate.agentGate, true);
  assert.equal(gate.loggedIn, true);
  assert.equal(gate.doneOnce, true);
  assert.equal(gate.doneCount, 1);
  assert.equal(gate.doneAt, new Date(1_700_000_000_000).toISOString());
  markDone(gate, 1_700_000_001_000);
  assert.equal(gate.doneCount, 2);
  assert.equal(gate.doneAt, new Date(1_700_000_001_000).toISOString());
});

test("login re-locks the agent routes without changing the unlock window", () => {
  const gate = state();
  gate.phase = "unlocked";
  gate.expiresAt = 99;
  markDone(gate, 1);
  markLogin(gate);
  assert.equal(gate.agentGate, false);
  assert.equal(gate.loggedIn, false);
  assert.equal(gate.expiresAt, 99);
  assert.equal(gate.phase, "unlocked");
});

test("pair re-locks and bumps the generation, invalidating an in-flight unlock", () => {
  const gate = state();
  gate.phase = "unlocked";
  gate.expiresAt = 5;
  gate.agentGate = true;
  gate.loggedIn = true;
  setSelection(gate, ["alpha"]);
  markPair(gate);
  assert.equal(gate.phase, "locked");
  assert.equal(gate.pairGen, 1);
  assert.equal(gate.agentGate, false);
  assert.equal(gate.loggedIn, false);
  assert.equal(gate.expiresAt, 0);
  assert.deepEqual(gate.selected, []);
});

test("zeroKeys fills the key buffers and drops the base state; idempotent", () => {
  const gate = state();
  const key = Buffer.alloc(32, 3);
  const salt = Buffer.alloc(16, 4);
  gate.vaultKey = key;
  gate.vaultSalt = salt;
  gate.baseState = { cookies: [], origins: [] };
  zeroKeys(gate);
  assert.ok(key.every((byte) => byte === 0));
  assert.equal(gate.vaultKey, null);
  assert.equal(gate.vaultSalt, null);
  assert.equal(gate.baseState, null);
  zeroKeys(gate);
});

test("statusPayload exposes exactly the documented wire fields", () => {
  const gate = state();
  gate.taps = 3;
  gate.phase = "unlocked";
  gate.expiresAt = 1_700_000_060_000;
  gate.selected = ["alpha"];
  gate.doneCount = 1;
  gate.doneAt = "2026-01-01T00:00:00.000Z";
  gate.agentGate = true;
  gate.loggedIn = true;
  const payload = statusPayload(gate, {
    host: "example.com",
    title: "Example",
    fp: "deadbeef",
    vault: true,
    captured: 0,
  });
  assert.deepEqual(payload, {
    host: "example.com",
    title: "Example",
    fp: "deadbeef",
    loggedIn: true,
    captured: 0,
    taps: 3,
    state: "unlocked",
    doneCount: 1,
    doneAt: "2026-01-01T00:00:00.000Z",
    agent: "open",
    expiresAt: new Date(1_700_000_060_000).toISOString(),
    vault: true,
    sites: ["alpha"],
  });
  assert.equal(
    statusPayload(state(), { host: "", title: "", fp: null, vault: false, captured: 0 }).expiresAt,
    null,
  );
});

test("statusPayload maskActivity hides owner activity but keeps the JSON shape", () => {
  const gate = state();
  gate.taps = 7;
  gate.phase = "unlocked";
  gate.loggedIn = true;
  gate.agentGate = false;
  const extras = { host: "", title: "", fp: null, vault: false, captured: 0 };
  const masked = statusPayload(gate, extras, { maskActivity: true });
  assert.equal(masked.loggedIn, false);
  assert.equal(masked.taps, 0);
  assert.deepEqual(Object.keys(masked), Object.keys(statusPayload(gate, extras)));
  const plain = statusPayload(gate, extras);
  assert.equal(plain.loggedIn, true);
  assert.equal(plain.taps, 7);
});
