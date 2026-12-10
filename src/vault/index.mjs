/**
 * Public vault surface.
 *
 * On-disk layout (frozen, existing installations depend on it):
 *   profile.vault  RVLT1 vault, AAD site tag "profile"
 *   totp.enc       RTOT1 vault for {secret, lastCounter}
 *   passkey.enc    plain JSON passkey state (wrapped 32-byte vault key)
 *   lockout.json   {fails, until, lockouts}
 *
 * Invariants this module protects (PLAN §4/I5): the modules it re-exports own the format and
 * crypto invariants; this file only aggregates them so callers have one import. Site knowledge is
 * never re-exported from here: only the pure `profile.mjs` helpers that take injected families.
 */

import { TOTP_FILE } from "./crypto.mjs";
import { LOCKOUT_FILE } from "./lockout.mjs";
import { PASSKEY_FILE } from "./passkey.mjs";
import { PROFILE_FILE } from "./profile.mjs";

/**
 * @typedef {object} VaultFileNames
 * @property {"profile.vault"} profile
 * @property {"totp.enc"} totp
 * @property {"passkey.enc"} passkey
 * @property {"lockout.json"} lockout
 */

/** @type {Readonly<VaultFileNames>} */
export const VAULT_FILE_NAMES = Object.freeze({
  profile: PROFILE_FILE,
  totp: TOTP_FILE,
  passkey: PASSKEY_FILE,
  lockout: LOCKOUT_FILE,
});

export * from "./crypto.mjs";
export * from "./fs.mjs";
export * from "./lockout.mjs";
export * from "./passkey.mjs";
export * from "./profile.mjs";
export * from "./totp.mjs";
