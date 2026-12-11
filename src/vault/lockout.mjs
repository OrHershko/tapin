/**
 * Persistent unlock lockout store (`lockout.json`).
 *
 * Purpose: survive restarts with the back-off state for failed unlocks. Three consecutive
 * failures start a lockout of 15 minutes * 2^lockouts (capped at 24 h); a success resets the
 * consecutive counter but keeps the level so alternating success/failure cannot defeat it.
 *
 * Invariants this module protects (PLAN §4/I5):
 * - A missing file means "not locked". An unreadable or corrupt file fails CLOSED (`until` =
 *   Number.MAX_SAFE_INTEGER) until an operator fixes or removes it; it is never treated as a
 *   fresh state and never silently overwritten by `recordFailure`.
 * - All time comes from the injected `now` argument; tests can advance the clock deterministically.
 * - The file format stays `{fails, until, lockouts}` (compact JSON, 0600, no `.bak`) so lockout
 *   files written by earlier tapin versions keep working.
 */

import { LockedError } from "../errors.mjs";
import { readVaultFile, writeVaultFile } from "./fs.mjs";

/** On-disk name of the lockout state. */
export const LOCKOUT_FILE = "lockout.json";

const LOCK_FAILS = 3;
const LOCK_BASE_MS = 15 * 60 * 1000;
const LOCK_CAP_MS = 24 * 60 * 60 * 1000;
const NEVER = Number.MAX_SAFE_INTEGER;

/**
 * Persisted lockout state.
 *
 * @typedef {object} LockoutState
 * @property {number} fails Consecutive failures since the last completed lockout.
 * @property {number} until Epoch ms when the lockout ends; 0 when not locked.
 * @property {number} lockouts Completed lockout levels (drives the exponential back-off).
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function nonNegativeInt(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}

/** @returns {LockoutState} */
function emptyState() {
  return { fails: 0, until: 0, lockouts: 0 };
}

/** @returns {LockoutState} Fail-closed state for a corrupt or unreadable file. */
function corruptState() {
  return { fails: 0, until: NEVER, lockouts: 0 };
}

/**
 * @param {string} raw
 * @returns {LockoutState | null}
 */
function parseState(raw) {
  try {
    const parsed = /** @type {unknown} */ (JSON.parse(raw));
    if (!isRecord(parsed)) return null;
    return {
      fails: nonNegativeInt(parsed.fails),
      until: nonNegativeInt(parsed.until),
      lockouts: nonNegativeInt(parsed.lockouts),
    };
  } catch {
    return null; // not JSON: caller maps this to the fail-closed state
  }
}

/**
 * Read the persisted state. Missing file -> fresh state; corrupt/unreadable -> fail closed.
 *
 * @param {string} dir Vault directory.
 * @returns {LockoutState}
 */
export function lockoutState(dir) {
  let raw;
  try {
    raw = readVaultFile(dir, LOCKOUT_FILE).toString("utf8");
  } catch (err) {
    const code = /** @type {{ code?: unknown }} */ (err).code;
    if (code === "ENOENT") return emptyState();
    return corruptState(); // permissions or IO error: fail closed
  }
  return parseState(raw) ?? corruptState();
}

/**
 * @param {string} dir
 * @param {LockoutState} state
 * @returns {void}
 */
function putLock(dir, state) {
  writeVaultFile(dir, LOCKOUT_FILE, Buffer.from(JSON.stringify(state), "utf8"), {
    keepBackup: false,
  });
}

/**
 * Record one failed unlock. The caller decides what counts as a failure (wrong code, wrong
 * passkey PRF, ...); this function only persists the consequence.
 *
 * @param {string} dir Vault directory.
 * @param {number} [now] Epoch ms, injectable for tests.
 * @returns {{ locked: boolean, until: number }}
 */
export function recordFailure(dir, now = Date.now()) {
  const state = lockoutState(dir);
  if (state.until === NEVER) return { locked: true, until: state.until };
  state.fails += 1;
  let locked = false;
  if (state.fails >= LOCK_FAILS) {
    state.until = now + Math.min(LOCK_BASE_MS * 2 ** state.lockouts, LOCK_CAP_MS);
    state.lockouts += 1;
    state.fails = 0;
    locked = true;
  }
  putLock(dir, state);
  return { locked, until: state.until };
}

/**
 * Reset the consecutive-failure count after a successful unlock, keeping the lockout level.
 * A corrupt file is left untouched; an unwritable file keeps the previous fail-safe state.
 *
 * @param {string} dir Vault directory.
 * @returns {void}
 */
export function clearFailures(dir) {
  const state = lockoutState(dir);
  if (state.until === NEVER) return;
  try {
    putLock(dir, { fails: 0, until: 0, lockouts: state.lockouts });
  } catch {
    // best effort by contract: the previous counters stay in place (fail safe)
  }
}

/**
 * Milliseconds remaining until the lockout ends; 0 when unlocked.
 *
 * @param {string} dir Vault directory.
 * @param {number} [now] Epoch ms, injectable for tests.
 * @returns {number}
 */
export function isLockedOut(dir, now = Date.now()) {
  const state = lockoutState(dir);
  return Math.max(0, state.until - now);
}

/**
 * Throw when the store is still locked. Gate code can use this instead of formatting the wait.
 *
 * @param {string} dir Vault directory.
 * @param {number} [now] Epoch ms, injectable for tests.
 * @returns {void}
 * @throws {LockedError} When a lockout is active (including the fail-closed corrupt state).
 */
export function assertNotLockedOut(dir, now = Date.now()) {
  if (isLockedOut(dir, now) > 0) throw new LockedError("vault: locked out");
}
