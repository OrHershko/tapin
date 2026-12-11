/**
 * Pin the constant-time comparison used for the pairing key and the session cookie. If either
 * check is ever "simplified" back to `===`, the crypto.timingSafeEqual spy sees no calls and
 * these tests fail (mutation-proven in the task report).
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import { pairingKeyMatches } from "../../src/ui/pairing.mjs";
import { createSessionStore } from "../../src/ui/session.mjs";

/**
 * Replace `crypto.timingSafeEqual` with a counting wrapper that keeps the real semantics.
 *
 * @param {import("node:test").TestContext} t
 * @returns {{ calls: number }}
 */
function spyOnTimingSafeEqual(t) {
  const original = crypto.timingSafeEqual;
  const state = { calls: 0 };
  t.mock.method(crypto, "timingSafeEqual", (/** @type {Buffer} */ a, /** @type {Buffer} */ b) => {
    state.calls += 1;
    return original(a, b);
  });
  return state;
}

/**
 * @param {string} cookie
 * @returns {import("node:http").IncomingMessage}
 */
function reqWithCookie(cookie) {
  return /** @type {import("node:http").IncomingMessage} */ (
    /** @type {unknown} */ ({ headers: cookie === "" ? {} : { cookie } })
  );
}

test("pairing key comparison goes through crypto.timingSafeEqual", (t) => {
  const spy = spyOnTimingSafeEqual(t);
  assert.equal(pairingKeyMatches("abc123", "abc123"), true);
  assert.equal(pairingKeyMatches("abc123", "abc124"), false);
  assert.ok(spy.calls >= 2, `timingSafeEqual calls: ${spy.calls}`);
});

test("session cookie comparison goes through crypto.timingSafeEqual", (t) => {
  const spy = spyOnTimingSafeEqual(t);
  const sessions = createSessionStore((size) => Buffer.alloc(size, 7));
  const value = sessions.issue();
  assert.equal(sessions.matches(reqWithCookie(`s=${value}`)), true);
  assert.equal(sessions.matches(reqWithCookie("s=wrong")), false);
  assert.equal(sessions.matches(reqWithCookie("")), false);
  assert.ok(spy.calls >= 2, `timingSafeEqual calls: ${spy.calls}`);
});
