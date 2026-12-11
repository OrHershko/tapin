/**
 * Encrypted vault and TOTP-secret envelopes.
 *
 * Purpose: derive scrypt keys and seal/open the two on-disk ciphertext formats that existing
 * installations rely on:
 *
 *   profile.vault  RVLT1 | salt(16) | iv(12) | tag(16) | ciphertext
 *                  AES-256-GCM, AAD = magic + salt + siteTag ("" is the old untagged layout)
 *   totp.enc       RTOT1 | salt(16) | iv(12) | tag(16) | ciphertext
 *                  AES-256-GCM, AAD = magic + salt, plaintext JSON {secret, lastCounter}
 *
 * Invariants this module protects (PLAN §4/I5):
 * - Key = scrypt(passphrase, salt, N=2^17, r=8, p=1, 32 bytes); the parameters and envelope
 *   layout are frozen so vaults written by earlier tapin versions keep opening.
 * - Every write uses a fresh random IV and the salt it was derived from; a key is never used
 *   with two IVs.
 * - Salt length is fixed at 16 bytes and every decrypt validates the magic, minimum length and
 *   GCM tag. All decrypt failures collapse into one generic error so callers get no oracle.
 * - Key buffers created locally are zero-filled in `finally`. Callers that receive `{obj, key,
 *   salt}` own the key and must zero it; that lifetime cannot be managed here.
 */

import crypto from "node:crypto";
import { VaultError } from "../errors.mjs";

/** Message for every vault decrypt/encrypt failure (no oracle). */
export const VAULT_GENERIC = "vault: wrong passphrase or corrupt";
/** Message for every TOTP-blob decrypt/encrypt failure (no oracle). */
export const TOTP_GENERIC = "totp: wrong passphrase or corrupt";
/** On-disk name of the encrypted TOTP secret. */
export const TOTP_FILE = "totp.enc";

/**
 * Persisted plaintext of `totp.enc`.
 *
 * @typedef {object} TotpPayload
 * @property {string} secret Base32 TOTP secret.
 * @property {number} lastCounter Highest accepted time step (replay guard).
 */

const MAGIC = Buffer.from("RVLT1");
const TOTP_MAGIC = Buffer.from("RTOT1");
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;
const MIN_BLOB = 5 + SALT_LEN + IV_LEN + TAG_LEN + 1;

/**
 * @typedef {object} BlobParts
 * @property {Buffer} salt
 * @property {Buffer} iv
 * @property {Buffer} tag
 * @property {Buffer} ct
 */

/**
 * Check that a key/salt pair has the only shape this format accepts.
 *
 * @param {unknown} key
 * @param {unknown} salt
 * @param {string} message
 * @returns {void}
 * @throws {VaultError} When the key is not 32 bytes or the salt is not 16 bytes.
 */
function assertKeySalt(key, salt, message) {
  if (!Buffer.isBuffer(key) || key.length !== KEY_LEN) {
    throw new VaultError(message);
  }
  if (!Buffer.isBuffer(salt) || salt.length !== SALT_LEN) {
    throw new VaultError(message);
  }
}

/**
 * Split and shape-check an envelope. Returns `null` instead of throwing so the exported decrypt
 * functions can turn every failure into their own generic error.
 *
 * @param {Buffer} magic
 * @param {unknown} buf
 * @returns {BlobParts | null}
 */
function splitBlob(magic, buf) {
  if (!Buffer.isBuffer(buf) || buf.length < MIN_BLOB) return null;
  if (!buf.subarray(0, magic.length).equals(magic)) return null;
  let offset = magic.length;
  const salt = Buffer.from(buf.subarray(offset, (offset += SALT_LEN)));
  const iv = buf.subarray(offset, (offset += IV_LEN));
  const tag = buf.subarray(offset, (offset += TAG_LEN));
  return { salt, iv, tag, ct: buf.subarray(offset) };
}

/**
 * AAD binds the ciphertext to its magic, salt and (for vaults) site tag.
 *
 * @param {Buffer} magic
 * @param {Buffer} salt
 * @param {string} siteTag
 * @returns {Buffer}
 */
function aad(magic, salt, siteTag) {
  return Buffer.concat([magic, salt, Buffer.from(String(siteTag || ""), "utf8")]);
}

/**
 * Seal one JSON value into the envelope format.
 *
 * @param {Buffer} magic
 * @param {Buffer} salt
 * @param {string} siteTag
 * @param {unknown} obj
 * @param {Buffer} key
 * @returns {Buffer}
 */
function seal(magic, salt, siteTag, obj, key) {
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(magic, salt, siteTag));
  const plaintext = Buffer.from(JSON.stringify(obj), "utf8");
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([magic, salt, iv, cipher.getAuthTag(), ct]);
}

/**
 * Open one envelope with an already-derived key.
 *
 * @template T
 * @param {Buffer} magic
 * @param {BlobParts} parts
 * @param {Buffer} key
 * @param {string} siteTag
 * @returns {T}
 */
function open(magic, parts, key, siteTag) {
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, parts.iv);
  decipher.setAAD(aad(magic, parts.salt, siteTag));
  decipher.setAuthTag(parts.tag);
  const plain = Buffer.concat([decipher.update(parts.ct), decipher.final()]).toString("utf8");
  return /** @type {T} */ (JSON.parse(plain));
}

/**
 * Derive the 32-byte master key. scrypt parameters are part of the on-disk contract.
 *
 * @param {string} passphrase
 * @param {Buffer} salt Exactly 16 bytes.
 * @returns {Buffer} Newly allocated key; the caller owns and must zero it.
 * @throws {VaultError} When the passphrase or salt has an invalid shape.
 */
export function deriveKey(passphrase, salt) {
  if (typeof passphrase !== "string" || passphrase.length === 0) {
    throw new VaultError(VAULT_GENERIC);
  }
  if (!Buffer.isBuffer(salt) || salt.length !== SALT_LEN) {
    throw new VaultError(VAULT_GENERIC);
  }
  return crypto.scryptSync(passphrase, salt, KEY_LEN, {
    N: 1 << 17,
    r: 8,
    p: 1,
    maxmem: 256 * 1024 * 1024,
  });
}

/**
 * Encrypt with an already-derived key and the salt it was derived from.
 *
 * @param {unknown} obj JSON-serializable payload.
 * @param {Buffer} key 32-byte key.
 * @param {Buffer} salt 16-byte salt that produced `key`.
 * @param {string} [siteTag] AAD site tag; "" is the untagged format-v1 layout.
 * @returns {Buffer}
 * @throws {VaultError} When inputs are invalid or serialization fails.
 */
export function encryptVaultWithKey(obj, key, salt, siteTag = "") {
  assertKeySalt(key, salt, VAULT_GENERIC);
  try {
    return seal(MAGIC, salt, siteTag, obj, key);
  } catch {
    throw new VaultError(VAULT_GENERIC);
  }
}

/**
 * Encrypt with a fresh random salt and a passphrase-derived key.
 *
 * @param {unknown} obj JSON-serializable payload.
 * @param {string} passphrase
 * @param {string} [siteTag]
 * @returns {Buffer}
 * @throws {VaultError} When the passphrase has an invalid shape or encryption fails.
 */
export function encryptVault(obj, passphrase, siteTag = "") {
  const salt = crypto.randomBytes(SALT_LEN);
  let key = null;
  try {
    key = deriveKey(passphrase, salt);
    return encryptVaultWithKey(obj, key, salt, siteTag);
  } catch {
    throw new VaultError(VAULT_GENERIC);
  } finally {
    if (key) key.fill(0);
  }
}

/**
 * Decrypt and return `{obj, key, salt}`. The caller owns `key` and must zero it; this shape is
 * used by the save path, which re-encrypts with the same salt and a fresh IV.
 *
 * @template T
 * @param {unknown} buf
 * @param {string} passphrase
 * @param {string} [siteTag]
 * @returns {{obj: T, key: Buffer, salt: Buffer}}
 * @throws {VaultError} For wrong passphrase, tampering, truncation or bad magic (one message).
 */
export function decryptVaultWithKey(buf, passphrase, siteTag = "") {
  let key = null;
  try {
    if (typeof passphrase !== "string" || passphrase.length === 0) {
      throw new VaultError(VAULT_GENERIC);
    }
    const parts = splitBlob(MAGIC, buf);
    if (!parts) throw new VaultError(VAULT_GENERIC);
    key = deriveKey(passphrase, parts.salt);
    return { obj: open(MAGIC, parts, key, siteTag), key, salt: parts.salt };
  } catch {
    if (key) key.fill(0);
    throw new VaultError(VAULT_GENERIC);
  }
}

/**
 * Decrypt, zero the derived key and return the payload only.
 *
 * @template T
 * @param {unknown} buf
 * @param {string} passphrase
 * @param {string} [siteTag]
 * @returns {T}
 * @throws {VaultError} For every decrypt failure (one message).
 */
export function decryptVault(buf, passphrase, siteTag = "") {
  const result = decryptVaultWithKey(buf, passphrase, siteTag);
  result.key.fill(0);
  return result.obj;
}

/**
 * Rewrite a TOTP blob with an already-derived key and the salt it was derived from.
 *
 * @param {TotpPayload} obj TOTP payload.
 * @param {Buffer} key 32-byte key.
 * @param {Buffer} salt 16-byte salt that produced `key`.
 * @returns {Buffer}
 * @throws {VaultError} When inputs are invalid or serialization fails.
 */
export function rewriteTotpBlob(obj, key, salt) {
  assertKeySalt(key, salt, TOTP_GENERIC);
  try {
    return seal(TOTP_MAGIC, salt, "", obj, key);
  } catch {
    throw new VaultError(TOTP_GENERIC);
  }
}

/**
 * Encrypt a TOTP blob with a fresh random salt and a passphrase-derived key.
 *
 * @param {TotpPayload} obj TOTP payload.
 * @param {string} passphrase
 * @returns {Buffer}
 * @throws {VaultError} When the passphrase has an invalid shape or encryption fails.
 */
export function encryptTotpBlob(obj, passphrase) {
  const salt = crypto.randomBytes(SALT_LEN);
  let key = null;
  try {
    key = deriveKey(passphrase, salt);
    return rewriteTotpBlob(obj, key, salt);
  } catch {
    throw new VaultError(TOTP_GENERIC);
  } finally {
    if (key) key.fill(0);
  }
}

/**
 * Decrypt a TOTP blob and return `{obj, key, salt}`. The caller owns `key` and must zero it.
 *
 * @param {unknown} buf
 * @param {string} passphrase
 * @returns {{obj: TotpPayload, key: Buffer, salt: Buffer}}
 * @throws {VaultError} For every decrypt failure (one message).
 */
export function decryptTotpBlob(buf, passphrase) {
  let key = null;
  try {
    if (typeof passphrase !== "string" || passphrase.length === 0) {
      throw new VaultError(TOTP_GENERIC);
    }
    const parts = splitBlob(TOTP_MAGIC, buf);
    if (!parts) throw new VaultError(TOTP_GENERIC);
    key = deriveKey(passphrase, parts.salt);
    return { obj: open(TOTP_MAGIC, parts, key, ""), key, salt: parts.salt };
  } catch {
    if (key) key.fill(0);
    throw new VaultError(TOTP_GENERIC);
  }
}

/**
 * Decrypt with an already-derived key. The key belongs to the caller and is not zeroed.
 *
 * @template T
 * @param {unknown} buf
 * @param {Buffer} key 32-byte key.
 * @param {string} [siteTag]
 * @returns {{obj: T, salt: Buffer}}
 * @throws {VaultError} For every decrypt failure (one message).
 */
export function decryptVaultWithRawKey(buf, key, siteTag = "") {
  try {
    if (!Buffer.isBuffer(key) || key.length !== KEY_LEN) {
      throw new VaultError(VAULT_GENERIC);
    }
    const parts = splitBlob(MAGIC, buf);
    if (!parts) throw new VaultError(VAULT_GENERIC);
    return { obj: open(MAGIC, parts, key, siteTag), salt: parts.salt };
  } catch {
    throw new VaultError(VAULT_GENERIC);
  }
}
