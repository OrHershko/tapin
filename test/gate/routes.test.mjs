import assert from "node:assert/strict";
import test from "node:test";

import {
  AGENT_ROUTES,
  LOCKED_OK_ROUTES,
  PHONE_ROUTES,
  POLLING_ROUTES,
  PRE_UNLOCK_ROUTES,
  ROUTES,
  ROUTE_SPECS,
  createRouteTable,
  decideGate,
} from "../../src/gate/routes.mjs";

/** @returns {Record<string, import("../../src/gate/routes.mjs").RouteHandler>} */
function handlers() {
  /** @type {Record<string, import("../../src/gate/routes.mjs").RouteHandler>} */
  const out = {};
  for (const entry of ROUTE_SPECS) out[entry.handler] = async () => ({ status: 200 });
  return out;
}

const ALL = { input: true, unsafeCredentialAccess: true };
const table = createRouteTable(handlers(), ALL);

/** @typedef {"403 locked" | "404 route" | "200"} Outcome */

/**
 * Hand-written expected gate outcomes for [locked, unlocked+agent locked, unlocked+open].
 * `null` means the route does not exist for that role (404 route).
 *
 * @type {Record<string, { phone: Outcome[] | null, agent: Outcome[] | null }>}
 */
const EXPECT = {
  frame: { phone: ["403 locked", "200", "200"], agent: null },
  status: { phone: ["200", "200", "200"], agent: ["200", "200", "200"] },
  snap: { phone: null, agent: ["403 locked", "403 locked", "200"] },
  text: { phone: null, agent: ["403 locked", "403 locked", "200"] },
  probe: { phone: null, agent: ["403 locked", "403 locked", "200"] },
  nav: { phone: null, agent: ["403 locked", "403 locked", "200"] },
  close: { phone: null, agent: ["200", "200", "200"] },
  click: { phone: null, agent: ["403 locked", "403 locked", "200"] },
  insert: { phone: null, agent: ["403 locked", "403 locked", "200"] },
  cookies: { phone: null, agent: ["403 locked", "403 locked", "200"] },
  storage: { phone: null, agent: ["403 locked", "403 locked", "200"] },
  reqlog: { phone: null, agent: ["403 locked", "403 locked", "200"] },
  fetch: { phone: null, agent: ["403 locked", "403 locked", "200"] },
  tap: { phone: ["403 locked", "200", "200"], agent: null },
  type: { phone: ["403 locked", "200", "200"], agent: null },
  key: { phone: ["403 locked", "200", "200"], agent: null },
  scroll: { phone: ["403 locked", "200", "200"], agent: null },
  back: { phone: ["403 locked", "200", "200"], agent: null },
  goto: { phone: ["403 locked", "200", "200"], agent: null },
  done: { phone: ["403 locked", "200", "200"], agent: null },
  login: { phone: ["403 locked", "200", "200"], agent: null },
  pair: { phone: ["200", "200", "200"], agent: null },
  unlock: { phone: ["200", "200", "200"], agent: null },
  "unlock-vaultkey": { phone: ["200", "200", "200"], agent: null },
  lock: { phone: ["200", "200", "200"], agent: null },
};

/**
 * Explicit matrix states. The third entry is the I2 regression case: the vault is
 * unlocked (and may have restored cookies) but the owner has not pressed Done yet.
 */
const CASES = [
  { label: "locked", index: 0, state: /** @type {const} */ ("locked"), agentOpen: false },
  {
    label: "locked, agentOpen flag set",
    index: 0,
    state: /** @type {const} */ ("locked"),
    agentOpen: true,
  },
  {
    label: "unlocked, not done",
    index: 1,
    state: /** @type {const} */ ("unlocked"),
    agentOpen: false,
  },
  {
    label: "unlocked, done",
    index: 2,
    state: /** @type {const} */ ("unlocked"),
    agentOpen: true,
  },
];

/** @param {Outcome} outcome */
function expected(outcome) {
  if (outcome === "200") return { status: 200 };
  const [status, error] = outcome.split(" ");
  return { status: Number(status), body: { error } };
}

test("the route table covers every declared name exactly once and every handler exists", () => {
  assert.equal(ROUTES, ROUTE_SPECS, "the PLAN name aliases the single source of truth");
  const names = ROUTE_SPECS.map((entry) => entry.name);
  assert.equal(new Set(names).size, names.length);
  assert.equal(table.length, ROUTE_SPECS.length);
  for (const entry of ROUTE_SPECS) {
    assert.equal(typeof entry.handler, "string");
    assert.ok(["GET", "POST"].includes(entry.method));
    assert.ok(["phone", "agent", "both"].includes(entry.role));
    assert.ok(entry.states.length > 0);
    assert.equal(entry.allowedStates, entry.states, `${entry.name} allowedStates alias`);
    assert.equal(typeof table.find((route) => route.name === entry.name)?.handler, "function");
  }
});

test("removed §5.5 routes and the in-gate page are absent", () => {
  for (const removed of ["", "apiget", "auth", "headers", "reqkeys", "captures"]) {
    for (const role of /** @type {Array<"phone" | "agent">} */ (["phone", "agent"])) {
      const decision = decideGate(table, {
        name: removed,
        method: "GET",
        role,
        state: "unlocked",
        agentOpen: true,
      });
      assert.deepEqual(decision, { ok: false, status: 404, body: { error: "route" } }, removed);
    }
  }
});

test("EVERY route x state x role has the exact documented gate outcome", () => {
  for (const entry of ROUTE_SPECS) {
    const row = EXPECT[entry.name];
    assert.ok(row, `missing expectation for ${entry.name}`);
    for (const role of /** @type {const} */ (["phone", "agent"])) {
      const outcomes = row[role];
      for (const scenario of CASES) {
        const index = scenario.index;
        const decision = decideGate(table, {
          name: entry.name,
          method: entry.method,
          role,
          state: scenario.state,
          agentOpen: scenario.agentOpen,
        });
        if (outcomes === null) {
          assert.deepEqual(
            decision,
            { ok: false, status: 404, body: { error: "route" } },
            `${entry.name} ${role} ${scenario.label}`,
          );
          continue;
        }
        const want = expected(outcomes[index]);
        assert.equal(decision.ok, want.status === 200, `${entry.name} ${role} ${scenario.label}`);
        if (decision.ok) continue;
        assert.equal(decision.status, want.status, `${entry.name} ${role} ${scenario.label}`);
        assert.deepEqual(decision.body, want.body, `${entry.name} ${role} ${scenario.label}`);
      }
    }
  }
});

test("wrong methods match the legacy server: GET-only + POST is 404, other mismatches 405", () => {
  /** @type {Array<[string, number, { error: string } | null]>} */
  const cases = [
    ["GET", 200, null],
    ["POST", 404, { error: "route" }],
    ["PUT", 405, { error: "method" }],
    ["DELETE", 405, { error: "method" }],
  ];
  for (const [method, status, body] of cases) {
    const decision = decideGate(table, {
      name: "frame",
      method,
      role: "phone",
      state: "unlocked",
      agentOpen: true,
    });
    if (status === 200) assert.equal(decision.ok, true);
    else {
      assert.equal(decision.ok, false);
      if (!decision.ok) {
        assert.equal(decision.status, status);
        assert.deepEqual(decision.body, body);
      }
    }
  }
  const postOnly = decideGate(table, {
    name: "nav",
    method: "GET",
    role: "agent",
    state: "unlocked",
    agentOpen: true,
  });
  assert.deepEqual(postOnly, { ok: false, status: 405, body: { error: "method" } });
  const statusPost = decideGate(table, {
    name: "status",
    method: "POST",
    role: "phone",
    state: "locked",
    agentOpen: false,
  });
  assert.deepEqual(statusPost, { ok: false, status: 404, body: { error: "route" } });
});

test("legacy gate order: locked/agent-open gates run before the method fallback", () => {
  /** @type {Array<[string, string, "phone" | "agent", "locked" | "unlocked", boolean]>} */
  const cases = [
    ["frame", "POST", "phone", "locked", false],
    ["frame", "PUT", "phone", "locked", false],
    ["nav", "GET", "agent", "locked", false],
    ["nav", "GET", "agent", "unlocked", false],
  ];
  for (const [name, method, role, state, agentOpen] of cases) {
    const decision = decideGate(table, { name, method, role, state, agentOpen });
    assert.deepEqual(decision, { ok: false, status: 403, body: { error: "locked" } }, name);
  }
  const unlockedPost = decideGate(table, {
    name: "frame",
    method: "POST",
    role: "phone",
    state: "unlocked",
    agentOpen: true,
  });
  assert.deepEqual(unlockedPost, { ok: false, status: 404, body: { error: "route" } });
  const unlockedPut = decideGate(table, {
    name: "frame",
    method: "PUT",
    role: "phone",
    state: "unlocked",
    agentOpen: true,
  });
  assert.deepEqual(unlockedPut, { ok: false, status: 405, body: { error: "method" } });
});

test("unknown routes and the other role's routes are 404 route in every state", () => {
  for (const state of /** @type {const} */ (["locked", "unlocked"])) {
    for (const [name, role] of /** @type {const} */ ([
      ["nope", "phone"],
      ["nope", "agent"],
      ["done", "agent"],
      ["unlock", "agent"],
      ["pair", "agent"],
      ["snap", "phone"],
    ])) {
      assert.deepEqual(
        decideGate(table, { name, method: "POST", role, state, agentOpen: true }),
        { ok: false, status: 404, body: { error: "route" } },
        name,
      );
    }
  }
});

test("capability-disabled routes answer exactly like unknown routes", () => {
  const safe = createRouteTable(handlers(), { input: false, unsafeCredentialAccess: false });
  for (const name of ["click", "insert", "cookies", "storage", "reqlog", "fetch"]) {
    assert.deepEqual(
      decideGate(safe, { name, method: "POST", role: "agent", state: "unlocked", agentOpen: true }),
      { ok: false, status: 404, body: { error: "route" } },
      name,
    );
  }
  assert.equal(
    decideGate(safe, {
      name: "snap",
      method: "GET",
      role: "agent",
      state: "unlocked",
      agentOpen: true,
    }).ok,
    true,
  );
  assert.equal(
    decideGate(table, {
      name: "click",
      method: "POST",
      role: "agent",
      state: "unlocked",
      agentOpen: true,
    }).ok,
    true,
  );
});

test("derived sets come from the route table and protect I2", () => {
  assert.equal(PHONE_ROUTES.has("frame"), true);
  assert.equal(PHONE_ROUTES.has("status"), true);
  assert.equal(PHONE_ROUTES.has("snap"), false);
  assert.equal(PHONE_ROUTES.has("unlock"), true);
  assert.equal(AGENT_ROUTES.has("snap"), true);
  assert.equal(AGENT_ROUTES.has("status"), true);
  assert.equal(AGENT_ROUTES.has("click"), true);
  assert.equal(AGENT_ROUTES.has("cookies"), true);
  assert.equal(AGENT_ROUTES.has("done"), false);
  assert.equal(AGENT_ROUTES.has("unlock"), false);
  assert.equal(AGENT_ROUTES.has("pair"), false);
  assert.deepEqual([...LOCKED_OK_ROUTES].sort(), [
    "close",
    "lock",
    "pair",
    "status",
    "unlock",
    "unlock-vaultkey",
  ]);
  assert.deepEqual([...PRE_UNLOCK_ROUTES].sort(), [...LOCKED_OK_ROUTES].sort());
  assert.equal(POLLING_ROUTES.has("frame"), true);
  assert.equal(POLLING_ROUTES.has("status"), true);
  assert.equal(POLLING_ROUTES.has("tap"), false);
  assert.equal(POLLING_ROUTES.has("snap"), false);
});

test("a table with a missing handler fails at construction, not on a request", () => {
  assert.throws(
    () => createRouteTable({}, ALL),
    (error) => error instanceof TypeError && error.message.includes("missing handler"),
  );
});
