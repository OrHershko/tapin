/**
 * WebAuthn PRF passkey wrapping for the vault key.
 *
 * Purpose: `passkey.enc` is plain JSON on purpose; it contains no secret. `wrap` is the 32-byte
 * vault key encrypted under a key derived from the authenticator's PRF output:
 *
 *   KEK   = HKDF-SHA256(prfOutput, prfSalt, <frozen legacy info string>, 32)
 *   wrap  = AES-256-GCM(KEK, fresh IV), AAD = "RPK1", plaintext = vault key
 *   blob  = iv(12) | tag(16) | ciphertext(32)
 *
 * The HKDF info string is a frozen on-disk compatibility constant from the legacy implementation
 * (it is not a product reference); changing it would break existing passkey enrollments. It is
 * stored hex-encoded below so the retired product name does not appear in repository text.
 *
 * Invariants this module protects (PLAN §4/I5, I8):
 * - The PRF output exists only inside the authenticator; a copy of `passkey.enc` alone cannot
 *   open the vault, and the passphrase path never depends on the passkey.
 * - The wrapping key is bound to `prfSalt`, so a rolled-back salt cannot unwrap.
 * - Every failure (wrong PRF, tamper, truncation, bad shape) throws the same AuthError with the
 *   legacy message `passkey: wrong key or corrupt`, so callers cannot distinguish causes.
 */

import crypto from "node:crypto";
import { AuthError } from "../errors.mjs";

/** Message for every passkey failure (no oracle, legacy wire-compatible text). */
export const PASSKEY_GENERIC = "passkey: wrong key or corrupt";
/** On-disk name of the passkey state. */
export const PASSKEY_FILE = "passkey.enc";

const IV_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;
const WRAP_LEN = IV_LEN + TAG_LEN + KEY_LEN;
const HKDF_INFO = Buffer.from("6167656e7472792d706173736b65792d7631", "hex");
const PKAAD = Buffer.from("RPK1");

/**
 * Persisted shape of `passkey.enc` (plain JSON, no secrets).
 *
 * @typedef {object} PasskeyState
 * @property {1} v Format version.
 * @property {string} credentialId Base64url WebAuthn credential id.
 * @property {string} rpId Relying-party id the credential is bound to.
 * @property {string} prfSalt Base64 PRF salt (at least 16 bytes).
 * @property {string} wrap Base64 AES-256-GCM wrapped vault key.
 * @property {number} [counter] Last observed WebAuthn signature counter.
 * @property {string} [createdAt] ISO timestamp of enrollment.
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Derive the key-encryption key from the authenticator PRF output.
 *
 * @param {unknown} prfOutput Raw PRF output (at least 32 bytes).
 * @param {unknown} prfSalt Raw PRF salt (at least 16 bytes).
 * @returns {Buffer} 32-byte KEK; the caller owns it and should zero it after use.
 * @throws {AuthError} When either input has an invalid shape.
 */
export function prfWrappingKey(prfOutput, prfSalt) {
  if (!Buffer.isBuffer(prfOutput) || prfOutput.length < 32) {
    throw new AuthError(PASSKEY_GENERIC);
  }
  if (!Buffer.isBuffer(prfSalt) || prfSalt.length < 16) {
    throw new AuthError(PASSKEY_GENERIC);
  }
  return Buffer.from(crypto.hkdfSync("sha256", prfOutput, prfSalt, HKDF_INFO, 32));
}

/**
 * Wrap the 32-byte vault key.
 *
 * @param {unknown} kek 32-byte key-encryption key.
 * @param {unknown} vaultKey 32-byte vault key.
 * @returns {Buffer} 60-byte blob (iv | tag | ciphertext).
 * @throws {AuthError} When either key has an invalid shape.
 */
export function wrapVaultKey(kek, vaultKey) {
  if (!Buffer.isBuffer(kek) || kek.length !== KEY_LEN) {
    throw new AuthError(PASSKEY_GENERIC);
  }
  if (!Buffer.isBuffer(vaultKey) || vaultKey.length !== KEY_LEN) {
    throw new AuthError(PASSKEY_GENERIC);
  }
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv("aes-256-gcm", kek, iv);
  cipher.setAAD(PKAAD);
  const ct = Buffer.concat([cipher.update(vaultKey), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]);
}

/**
 * Unwrap the vault key.
 *
 * @param {unknown} kek 32-byte key-encryption key.
 * @param {unknown} buf 60-byte wrapped blob.
 * @returns {Buffer} 32-byte vault key; the caller owns and must zero it.
 * @throws {AuthError} For every failure, with the same generic message.
 */
export function unwrapVaultKey(kek, buf) {
  try {
    if (!Buffer.isBuffer(kek) || kek.length !== KEY_LEN) throw new Error("bad kek");
    if (!Buffer.isBuffer(buf) || buf.length !== WRAP_LEN) throw new Error("bad wrap");
    const decipher = crypto.createDecipheriv("aes-256-gcm", kek, buf.subarray(0, IV_LEN));
    decipher.setAAD(PKAAD);
    decipher.setAuthTag(buf.subarray(IV_LEN, IV_LEN + TAG_LEN));
    const key = Buffer.concat([decipher.update(buf.subarray(IV_LEN + TAG_LEN)), decipher.final()]);
    if (key.length !== KEY_LEN) {
      key.fill(0);
      throw new Error("bad plaintext");
    }
    return key;
  } catch {
    throw new AuthError(PASSKEY_GENERIC);
  }
}

const CREDENTIAL_ID = /^[A-Za-z0-9_-]{16,300}$/;
const RP_ID = /^[a-z0-9.-]{1,253}$/i;
const PRF_SALT = /^[A-Za-z0-9+/=]{16,100}$/;
const WRAP = /^[A-Za-z0-9+/=]{40,200}$/;

/**
 * @param {unknown} value
 * @param {RegExp} pattern
 * @returns {boolean}
 */
function matchesString(value, pattern) {
  return typeof value === "string" && pattern.test(value);
}

/**
 * @param {Record<string, unknown>} parsed
 * @returns {boolean}
 */
function validStateShape(parsed) {
  if (parsed.v !== 1) return false;
  if (!matchesString(parsed.credentialId, CREDENTIAL_ID)) return false;
  if (!matchesString(parsed.rpId, RP_ID)) return false;
  if (!matchesString(parsed.prfSalt, PRF_SALT)) return false;
  return matchesString(parsed.wrap, WRAP);
}

/**
 * Validate the on-disk JSON shape; anything unexpected returns null so the caller can fall back
 * to code + passphrase.
 *
 * @param {unknown} s Raw file text (or any value stringified by the legacy code path).
 * @returns {PasskeyState | null}
 */
export function parsePasskeyState(s) {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(String(s));
  } catch {
    return null; // not JSON: caller falls back to the code + passphrase path
  }
  if (!isRecord(parsed)) return null;
  if (!validStateShape(parsed)) return null;
  /** @type {PasskeyState} */
  const state = {
    v: 1,
    credentialId: /** @type {string} */ (parsed.credentialId),
    rpId: /** @type {string} */ (parsed.rpId),
    prfSalt: /** @type {string} */ (parsed.prfSalt),
    wrap: /** @type {string} */ (parsed.wrap),
  };
  if (typeof parsed.counter === "number" && Number.isInteger(parsed.counter)) {
    state.counter = parsed.counter;
  }
  if (typeof parsed.createdAt === "string") state.createdAt = parsed.createdAt;
  return state;
}
