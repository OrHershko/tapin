/**
 * Secret minting and validation for the tapin stack (PLAN §5.7).
 *
 * Invariants this module protects:
 * - All three secrets come from `crypto.randomBytes` (injectable `rng` for tests) and are
 *   hex-encoded: agentToken = 18 bytes -> 36 hex, phoneToken = 24 bytes -> 48 hex,
 *   pairKey = 18 bytes -> 36 hex.
 * - The three secrets are always distinct (pairKey is re-minted on the astronomically
 *   unlikely collision with agentToken; agentToken and phoneToken differ by length).
 * - Validators are strict lowercase-hex shape checks; the supervisor never logs or prints a
 *   secret value (I9), only shapes.
 */

import crypto from "node:crypto";

/** @typedef {(bytes: number) => Buffer} Rng */

/**
 * Minted stack secrets (PLAN §5.7). Never put these in argv/env/logs; the supervisor hands
 * them to the children in the one-line JSON boot message on stdin.
 *
 * @typedef {object} Secrets
 * @property {string} agentToken 36 hex chars (18 bytes) — agent role token for the gate.
 * @property {string} phoneToken 48 hex chars (24 bytes) — phone role token.
 * @property {string} pairKey 36 hex chars (18 bytes) — one-use pairing key in the link `?k=`.
 */

export const AGENT_TOKEN_BYTES = 18;
export const PHONE_TOKEN_BYTES = 24;
export const PAIR_KEY_BYTES = 18;

export const AGENT_TOKEN_RE = /^[0-9a-f]{36}$/;
export const PHONE_TOKEN_RE = /^[0-9a-f]{48}$/;
export const PAIR_KEY_RE = /^[0-9a-f]{36}$/;
/** Boot-message shape check used by children (PLAN §5.7): 24-64 hex chars. */
export const HEX_SECRET_RE = /^[0-9a-f]{24,64}$/;

/**
 * Mint the three stack secrets.
 *
 * @param {Rng} [rng] Randomness source, defaults to `crypto.randomBytes`.
 * @returns {Secrets}
 */
export function mintSecrets(rng = crypto.randomBytes) {
  const agentToken = rng(AGENT_TOKEN_BYTES).toString("hex");
  const phoneToken = rng(PHONE_TOKEN_BYTES).toString("hex");
  let pairKey = rng(PAIR_KEY_BYTES).toString("hex");
  while (pairKey === agentToken) pairKey = rng(PAIR_KEY_BYTES).toString("hex");
  return { agentToken, phoneToken, pairKey };
}

/**
 * @param {unknown} v
 * @returns {v is string} True when v is a 36-hex agent token.
 */
export function isAgentToken(v) {
  return typeof v === "string" && AGENT_TOKEN_RE.test(v);
}

/**
 * @param {unknown} v
 * @returns {v is string} True when v is a 48-hex phone token.
 */
export function isPhoneToken(v) {
  return typeof v === "string" && PHONE_TOKEN_RE.test(v);
}

/**
 * @param {unknown} v
 * @returns {v is string} True when v is a 36-hex pair key.
 */
export function isPairKey(v) {
  return typeof v === "string" && PAIR_KEY_RE.test(v);
}

/**
 * @param {unknown} v
 * @returns {boolean} True when v is 24-64 lowercase hex chars (boot-message secret shape).
 */
export function isHexSecret(v) {
  return typeof v === "string" && HEX_SECRET_RE.test(v);
}

/**
 * Assert a minted secrets object is well-formed and the three values are distinct.
 *
 * @param {unknown} s
 * @returns {asserts s is Secrets}
 */
export function assertSecrets(s) {
  if (typeof s !== "object" || s === null) throw new TypeError("secrets must be an object");
  const o = /** @type {Record<string, unknown>} */ (s);
  if (!isAgentToken(o.agentToken)) throw new TypeError("agentToken must be 36 hex chars");
  if (!isPhoneToken(o.phoneToken)) throw new TypeError("phoneToken must be 48 hex chars");
  if (!isPairKey(o.pairKey)) throw new TypeError("pairKey must be 36 hex chars");
  if (o.agentToken === o.phoneToken || o.agentToken === o.pairKey || o.phoneToken === o.pairKey) {
    throw new TypeError("agentToken, phoneToken and pairKey must be distinct");
  }
}
