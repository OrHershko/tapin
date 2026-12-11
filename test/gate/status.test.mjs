import assert from "node:assert/strict";
import test from "node:test";

import {
  TOKENS,
  call,
  createScriptedPage,
  done,
  startTestGate,
  unlockFixture,
} from "./support.mjs";

/**
 * @param {import("../../src/gate/index.mjs").GateHandle} gate
 * @param {string} token
 * @returns {Promise<Record<string, unknown>>}
 */
async function status(gate, token) {
  const result = await call(gate.port, token, "status");
  assert.equal(result.status, 200);
  return /** @type {Record<string, unknown>} */ (result.json());
}

test("status hides page host and title from the agent until Done", async (t) => {
  const scripted = createScriptedPage({ title: "Alpha sign-in" });
  const { gate } = await startTestGate(t, { page: scripted.page });

  const lockedPhone = await status(gate, TOKENS.phoneToken);
  const lockedAgent = await status(gate, TOKENS.agentToken);
  for (const payload of [lockedPhone, lockedAgent]) {
    assert.equal(payload.host, "", "no browser exists while locked");
    assert.equal(payload.title, "");
    assert.equal("host" in payload && "title" in payload, true, "the JSON shape is unchanged");
  }

  await unlockFixture(gate, TOKENS);
  const phone = await status(gate, TOKENS.phoneToken);
  assert.equal(phone.state, "unlocked");
  assert.equal(phone.host, "alpha.example.com", "the phone role keeps the full status");
  assert.equal(phone.title, "Alpha sign-in");

  const agent = await status(gate, TOKENS.agentToken);
  assert.equal(agent.state, "unlocked");
  assert.equal(agent.loggedIn, false, "loggedIn is masked for the agent before Done");
  assert.equal(agent.taps, 0, "taps are masked for the agent before Done");
  assert.equal(agent.host, "", "the agent sees no host before Done");
  assert.equal(agent.title, "", "the agent sees no title before Done");
  assert.equal("host" in agent && "title" in agent, true, "the JSON shape is unchanged");

  await done(gate, TOKENS);
  const open = await status(gate, TOKENS.agentToken);
  assert.equal(open.host, "alpha.example.com");
  assert.equal(open.title, "Alpha sign-in");
});

test("status masks taps and loggedIn for the agent while the agent gate is closed", async (t) => {
  const scripted = createScriptedPage({ title: "Alpha sign-in" });
  const { gate } = await startTestGate(t, { page: scripted.page });

  // Locked phase: no browser, no activity yet — both roles see the masked values.
  for (const token of [TOKENS.phoneToken, TOKENS.agentToken]) {
    const payload = await status(gate, token);
    assert.equal(payload.state, "locked");
    assert.equal(payload.loggedIn, false);
    assert.equal(payload.taps, 0);
  }

  await unlockFixture(gate, TOKENS);
  for (const [x, y] of [
    [10, 20],
    [30, 40],
  ]) {
    const tap = await call(gate.port, TOKENS.phoneToken, "tap", { body: { x, y } });
    assert.equal(tap.status, 200);
  }

  // Unlocked but agent gate closed: the phone sees the true counters, the agent does not.
  const phone = await status(gate, TOKENS.phoneToken);
  assert.equal(phone.state, "unlocked");
  assert.equal(phone.loggedIn, true, "the restored session is real for the phone");
  assert.equal(phone.taps, 2, "the phone sees the real tap count");
  const agent = await status(gate, TOKENS.agentToken);
  assert.equal(agent.state, "unlocked");
  assert.equal(agent.loggedIn, false, "the agent must not learn loggedIn before Done");
  assert.equal(agent.taps, 0, "the agent must not learn the tap count before Done");
  assert.equal("loggedIn" in agent && "taps" in agent, true, "the JSON shape is unchanged");

  // After Done the agent gate is open and the agent sees the true values.
  await done(gate, TOKENS);
  const open = await status(gate, TOKENS.agentToken);
  assert.equal(open.agent, "open");
  assert.equal(open.loggedIn, true);
  assert.equal(open.taps, 2);

  // Manual login re-closes the agent gate: the mask returns for the agent only.
  const login = await call(gate.port, TOKENS.phoneToken, "login", { body: {} });
  assert.equal(login.status, 200);
  const relockedAgent = await status(gate, TOKENS.agentToken);
  assert.equal(relockedAgent.agent, "locked");
  assert.equal(relockedAgent.loggedIn, false);
  assert.equal(relockedAgent.taps, 0);
  const relockedPhone = await status(gate, TOKENS.phoneToken);
  assert.equal(relockedPhone.agent, "locked");
  assert.equal(relockedPhone.loggedIn, false, "login clears loggedIn for the phone too");
  assert.equal(relockedPhone.taps, 2, "the phone keeps the true tap count");
});
