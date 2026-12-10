/**
 * RFC 6238 TOTP (SHA-1, 6 digits, 30 s) and base32 helpers.
 *
 * Purpose: compute and verify one-time codes for the online gate; the secret at rest is handled
 * by `crypto.mjs` (RTOT1 envelope).
 *
 * Invariants this module protects (PLAN §4/I8):
 * - Verification accepts the current step and +-1 step only. Every candidate is compared with
 *   `crypto.timingSafeEqual`, with no early exit, so timing does not reveal the matching step.
 * - A code whose counter is <= the caller's stored `lastCounter` is a replay and is rejected.
 *   Persisting the returned counter is the caller's job; this module never stores state.
 * - Failures are reported as `{ok:false, counter:null}` (invalid input or replay), not thrown.
 */

import crypto from "node:crypto";
import { VaultError } from "../errors.mjs";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/**
 * @typedef {object} TotpVerification
 * @property {boolean} ok
 * @property {number | null} counter Accepted time step, or null.
 */

/**
 * Encode bytes as RFC 4648 base32 without padding.
 *
 * @param {Buffer | Uint8Array} buf
 * @returns {string}
 */
export function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/**
 * Decode RFC 4648 base32, ignoring spaces and `=`.
 *
 * @param {string} input
 * @returns {Buffer}
 * @throws {VaultError} When the text is empty or contains non-base32 characters.
 */
export function base32Decode(input) {
  const text = String(input).toUpperCase().replace(/[\s=]/g, "");
  if (!text.length || /[^A-Z2-7]/.test(text)) {
    throw new VaultError("base32");
  }
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of text) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
      value &= (1 << bits) - 1;
    }
  }
  return Buffer.from(out);
}

/**
 * HOTP for one counter value.
 *
 * @param {Buffer} key
 * @param {number} counter
 * @param {number} digits
 * @returns {string}
 */
function hotp(key, counter, digits) {
  const block = Buffer.alloc(8);
  block.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac("sha1", key).update(block).digest();
  const offset = digest[digest.length - 1] & 15;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    (digest[offset + 1] << 16) |
    (digest[offset + 2] << 8) |
    digest[offset + 3];
  return String(binary % 10 ** digits).padStart(digits, "0");
}

/**
 * Compute the code for a point in time.
 *
 * @param {string} secretBase32
 * @param {number} [t] Epoch milliseconds.
 * @param {number} [step] Seconds per time step.
 * @param {number} [digits]
 * @returns {string}
 * @throws {VaultError} When the secret is not valid base32.
 */
export function totp(secretBase32, t = Date.now(), step = 30, digits = 6) {
  return hotp(base32Decode(secretBase32), Math.floor(t / 1000 / step), digits);
}

/**
 * Constant-time comparison of one candidate code against one counter.
 *
 * @param {Buffer} key
 * @param {Buffer} want
 * @param {number} counter
 * @returns {boolean}
 */
function matchesCounter(key, want, counter) {
  if (counter < 0) return false;
  const candidate = Buffer.from(hotp(key, counter, 6));
  return crypto.timingSafeEqual(candidate, want);
}

/**
 * Verify a code against the current step and +-1, rejecting replays.
 *
 * @param {string} secretBase32
 * @param {unknown} code
 * @param {number} [t] Epoch milliseconds.
 * @param {number} [lastCounter] Highest counter already accepted, or -1.
 * @returns {TotpVerification}
 */
export function verifyTotp(secretBase32, code, t = Date.now(), lastCounter = -1) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return { ok: false, counter: null };
  let key;
  try {
    key = base32Decode(secretBase32);
  } catch {
    return { ok: false, counter: null }; // invalid stored secret: treated as a failed code
  }
  const now = Math.floor(t / 1000 / 30);
  const want = Buffer.from(code);
  let best = null;
  for (const counter of [now - 1, now, now + 1]) {
    if (!matchesCounter(key, want, counter)) continue;
    if (counter <= lastCounter) continue;
    if (best === null || counter > best) best = counter;
  }
  if (best === null) return { ok: false, counter: null };
  return { ok: true, counter: best };
}

/**
 * Generate a new 20-byte (160-bit) secret.
 *
 * @param {(size: number) => Buffer} [rng] Injectable randomness for tests.
 * @returns {string} Base32 secret, no padding.
 */
export function genSecretBase32(rng = crypto.randomBytes) {
  return base32Encode(rng(20));
}

/**
 * Build an otpauth:// URI for authenticator apps.
 *
 * @param {string} secret
 * @param {string} account
 * @param {string} issuer
 * @returns {string}
 */
export function otpauthUri(secret, account, issuer) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const query = `secret=${secret}&issuer=${encodeURIComponent(issuer)}`;
  return `otpauth://totp/${label}?${query}&algorithm=SHA1&digits=6&period=30`;
}
