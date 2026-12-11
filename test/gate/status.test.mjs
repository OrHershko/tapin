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
  assert.equal(agent.loggedIn, true, "the restored session is still reported");
  assert.equal(agent.host, "", "the agent sees no host before Done");
  assert.equal(agent.title, "", "the agent sees no title before Done");
  assert.equal("host" in agent && "title" in agent, true, "the JSON shape is unchanged");

  await done(gate, TOKENS);
  const open = await status(gate, TOKENS.agentToken);
  assert.equal(open.host, "alpha.example.com");
  assert.equal(open.title, "Alpha sign-in");
});
