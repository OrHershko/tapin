import assert from "node:assert/strict";
import test from "node:test";

import { constantTimeEqual, isTokenShape, resolveRole } from "../../src/gate/tokens.mjs";
import { TOKENS } from "./support.mjs";

test("constantTimeEqual: equal strings only, unequal lengths are compared and rejected", () => {
  assert.equal(constantTimeEqual("abcd", "abcd"), true);
  assert.equal(constantTimeEqual("abcd", "abce"), false);
  assert.equal(constantTimeEqual("abcd", "abc"), false);
  assert.equal(constantTimeEqual("abc", "abcd"), false);
  assert.equal(constantTimeEqual("", ""), true);
  assert.equal(constantTimeEqual("a", ""), false);
  assert.equal(constantTimeEqual(undefined, ""), true);
  assert.equal(constantTimeEqual(null, "null"), false);
  assert.equal(constantTimeEqual(42, "42"), false);
  assert.equal(constantTimeEqual(TOKENS.agentToken, TOKENS.agentToken), true);
});

test("isTokenShape accepts exactly 24-64 lowercase hex chars", () => {
  assert.equal(isTokenShape("a".repeat(24)), true);
  assert.equal(isTokenShape("0123456789abcdef".repeat(4)), true);
  assert.equal(isTokenShape("a".repeat(64)), true);
  assert.equal(isTokenShape("a".repeat(23)), false);
  assert.equal(isTokenShape("a".repeat(65)), false);
  assert.equal(isTokenShape("A".repeat(24)), false);
  assert.equal(isTokenShape("g".repeat(24)), false);
  assert.equal(isTokenShape(undefined), false);
});

test("resolveRole: phone, agent, unknown; both comparisons always run", () => {
  assert.equal(resolveRole(TOKENS.phoneToken, TOKENS), "phone");
  assert.equal(resolveRole(TOKENS.agentToken, TOKENS), "agent");
  assert.equal(resolveRole("f".repeat(48), TOKENS), null);
  assert.equal(resolveRole("", TOKENS), null);
  assert.equal(resolveRole(undefined, TOKENS), null);
  assert.equal(resolveRole(TOKENS.phoneToken.slice(0, -1), TOKENS), null);
  assert.equal(resolveRole(TOKENS.agentToken.slice(0, -1), TOKENS), null);
  // A one-character difference from either token is unknown, not the other role.
  const almostPhone = `${TOKENS.phoneToken.slice(0, -1)}${TOKENS.phoneToken.endsWith("0") ? "1" : "0"}`;
  assert.equal(resolveRole(almostPhone, TOKENS), null);
});

test("identical tokens resolve to phone (boot validation rejects this first)", () => {
  const same = { agentToken: TOKENS.agentToken, phoneToken: TOKENS.agentToken };
  assert.equal(resolveRole(TOKENS.agentToken, same), "phone");
});
