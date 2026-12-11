/**
 * Gate token checks and role resolution (PLAN §4/I2).
 *
 * Purpose: map the first path segment of a gate request to exactly one of the two roles.
 *
 * Invariants this module protects:
 * - comparisons use `crypto.timingSafeEqual` over equal-length buffers; unequal lengths are
 *   compared too (padded to the longer length), so the length of a guessed token cannot be
 *   learned from timing;
 * - both role comparisons always run before a role is chosen, so an unknown token yields the
 *   same amount of comparison work as a token that matches one role;
 * - if the tokens are identical (impossible after boot validation) the phone role wins,
 *   matching the documented `phone || agent` ordering without granting agent-only routes.
 */

import crypto from "node:crypto";

/** Accepted token format from the boot message (PLAN §5.7). */
const TOKEN_RE = /^[0-9a-f]{24,64}$/;

/**
 * @typedef {object} GateSecrets
 * @property {string} agentToken
 * @property {string} phoneToken
 */

/**
 * @typedef {"phone" | "agent"} GateRole
 */

/**
 * @param {unknown} value
 * @returns {boolean} True for 24-64 lowercase hex characters.
 */
export function isTokenShape(value) {
  return typeof value === "string" && TOKEN_RE.test(value);
}

/**
 * Compare two strings without leaking which byte or length differs. A zero-length pair still
 * performs one `timingSafeEqual` call on a one-byte buffer.
 *
 * @param {unknown} given
 * @param {unknown} expected
 * @returns {boolean}
 */
export function constantTimeEqual(given, expected) {
  const a = Buffer.from(typeof given === "string" ? given : "", "utf8");
  const b = Buffer.from(typeof expected === "string" ? expected : "", "utf8");
  const size = Math.max(a.length, b.length, 1);
  const paddedA = Buffer.alloc(size);
  const paddedB = Buffer.alloc(size);
  a.copy(paddedA, 0, 0, Math.min(a.length, size));
  b.copy(paddedB, 0, 0, Math.min(b.length, size));
  const equal = crypto.timingSafeEqual(paddedA, paddedB);
  return equal && a.length === b.length;
}

/**
 * Resolve the role of a token. Both comparisons always run; `null` means unknown.
 *
 * @param {unknown} token
 * @param {GateSecrets} secrets
 * @returns {GateRole | null}
 */
export function resolveRole(token, secrets) {
  const phone = constantTimeEqual(token, secrets.phoneToken);
  const agent = constantTimeEqual(token, secrets.agentToken);
  if (phone) return "phone";
  if (agent) return "agent";
  return null;
}
