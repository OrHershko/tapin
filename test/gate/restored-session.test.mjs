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
 * Every agent route except `status` and `close`, with a request body the handler accepts
 * once the gate lets it through.
 *
 * @type {ReadonlyArray<{ name: string, method: "GET" | "POST", body?: Record<string, unknown> }>}
 */
const GATED_AGENT_ROUTES = Object.freeze([
  { name: "snap", method: "GET" },
  { name: "text", method: "GET" },
  { name: "probe", method: "GET" },
  { name: "nav", method: "POST", body: { url: "https://alpha.example.com/login" } },
  { name: "click", method: "POST", body: { text: "Continue" } },
  { name: "insert", method: "POST", body: { text: "agent text" } },
  { name: "cookies", method: "GET" },
  { name: "storage", method: "GET" },
  { name: "reqlog", method: "GET" },
  { name: "fetch", method: "POST", body: { url: "https://alpha.example.com/api" } },
]);

/**
 * @param {import("../../src/gate/index.mjs").GateHandle} gate
 * @param {string} token
 * @returns {Promise<Record<string, unknown>>}
 */
async function statusOf(gate, token) {
  const result = await call(gate.port, token, "status");
  assert.equal(result.status, 200);
  return /** @type {Record<string, unknown>} */ (result.json());
}

/**
 * @param {import("../../src/gate/index.mjs").GateHandle} gate
 * @param {number} expectedStatus
 * @returns {Promise<void>}
 */
async function assertAgentRoutes(gate, expectedStatus) {
  for (const route of GATED_AGENT_ROUTES) {
    const result = await call(gate.port, TOKENS.agentToken, route.name, {
      method: route.method,
      ...(route.body ? { body: route.body } : {}),
    });
    if (expectedStatus === 403) {
      assert.equal(result.status, 403, `${route.name} must stay locked before Done`);
      assert.deepEqual(result.json(), { error: "locked" }, route.name);
    } else {
      assert.notEqual(result.status, 403, `${route.name} must open after Done`);
    }
  }
}

test("a restored session never opens agent routes: only Done does", async (t) => {
  const scripted = createScriptedPage({ origin: "https://www.example.com" });
  const { gate, engine } = await startTestGate(t, { unsafe: true, page: scripted.page });
  await unlockFixture(gate, TOKENS);

  const launch = engine.calls.find((entry) => entry.method === "launch");
  assert.ok(launch, "the unlock launched a browser");
  const options = /** @type {{ storageState: { cookies: unknown[] } }} */ (launch.args[0]);
  assert.equal(
    options.storageState.cookies.length > 0,
    true,
    "precondition: this vault restored at least one cookie",
  );

  const before = await statusOf(gate, TOKENS.agentToken);
  assert.equal(before.state, "unlocked");
  assert.equal(before.loggedIn, false, "the agent cannot see loggedIn before Done");
  assert.equal(before.agent, "locked", "restored cookies must not open the agent gate");
  const beforePhone = await statusOf(gate, TOKENS.phoneToken);
  assert.equal(
    beforePhone.loggedIn,
    true,
    "the restored session still reports loggedIn to the phone",
  );

  await assertAgentRoutes(gate, 403);

  const session = /** @type {import("../../src/gate/engine/fake.mjs").FakeSession} */ (
    engine.lastSession
  );
  session.emitRequest({
    url: "https://alpha.example.com/before-done",
    queryKeys: [],
    method: "GET",
    resourceType: "document",
    headerNames: [],
    bodyKeys: null,
  });

  await done(gate, TOKENS);
  const after = await statusOf(gate, TOKENS.agentToken);
  assert.equal(after.agent, "open", "Done opens the agent gate");
  await assertAgentRoutes(gate, 200);

  const reqlog = await call(gate.port, TOKENS.agentToken, "reqlog");
  assert.deepEqual(reqlog.json(), [], "the pre-Done request was never recorded");
});
