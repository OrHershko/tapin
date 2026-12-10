/**
 * Phone session cookie primitives.
 *
 * Purpose: hold the one server-side session value the pairing flow mints and decide whether an
 * inbound request carries it.
 *
 * Invariants this module protects (PLAN §4/I1):
 * - The value is 24 random bytes (hex), replaced on every pairing; only one session exists at a
 *   time and it dies with the process.
 * - Comparison is constant-time over fixed-length digests, so a wrong cookie never short-circuits
 *   on length (unlike the legacy length-check helper).
 * - The cookie is `HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=14400`.
 */

import crypto from "node:crypto";

/** Name of the session cookie. */
export const SESSION_COOKIE = "s";
/** Cookie lifetime in seconds (4 h cap; the server-side value is the real gate). */
export const SESSION_MAX_AGE_SECONDS = 14400;
const SESSION_BYTES = 24;

/**
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean} True when both non-empty strings are equal (constant time).
 */
export function secretsEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length === 0 || b.length === 0) {
    return false;
  }
  const da = crypto.createHash("sha256").update(a, "utf8").digest();
  const db = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(da, db);
}

/**
 * Extract one cookie value from a Cookie header (last occurrence wins, same as a browser).
 *
 * @param {unknown} header
 * @param {string} [name]
 * @returns {string} Empty string when absent.
 */
export function cookieValue(header, name = SESSION_COOKIE) {
  if (typeof header !== "string" || header.length === 0) return "";
  let found = "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    found = part.slice(eq + 1).trim();
  }
  return found;
}

/**
 * Build the `Set-Cookie` value for a session.
 *
 * @param {string} value
 * @returns {string}
 */
export function sessionCookie(value) {
  return `${SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}`;
}

/**
 * @typedef {object} SessionStore
 * @property {() => string} issue Mint a fresh session value and make it current.
 * @property {() => void} clear Drop the current session.
 * @property {(req: import("node:http").IncomingMessage) => boolean} matches True for the current value.
 * @property {() => boolean} active Whether a session exists.
 * @property {() => string} current Current value ("" when none); used to build the cookie header.
 */

/**
 * Create the single-session store.
 *
 * @param {(size: number) => Buffer} rng
 * @returns {SessionStore}
 */
export function createSessionStore(rng) {
  /** @type {string} */
  let value = "";
  return {
    issue() {
      value = rng(SESSION_BYTES).toString("hex");
      return value;
    },
    clear() {
      value = "";
    },
    matches(req) {
      return value.length > 0 && secretsEqual(cookieValue(req.headers.cookie), value);
    },
    active: () => value.length > 0,
    current: () => value,
  };
}
