/**
 * Pairing-window state machine.
 *
 * Purpose: decide whether a `?k=` request may become the one phone session, and expose the small
 * state snapshot the supervisor/tests need (`pairedCount`, `pairingClosed`, `windowExpiresAt`).
 *
 * Invariants this module protects (PLAN §4/I1, §5.7):
 * - One-use by default: `maxPairings` successful pairings per process. Reservations are counted
 *   synchronously before the async gate call, so concurrent requests cannot exceed the limit; a
 *   failed gate call rolls the reservation back.
 * - A wrong key never consumes a pairing; the key comparison is constant-time (see session.mjs).
 * - The window starts when the UI process starts and is never extended by a lookup.
 * - The first successful pairing wins; `burn()` (lockout) and a proxied `done` close pairing for
 *   the rest of the process.
 */

import { secretsEqual } from "./session.mjs";

/**
 * @typedef {object} PairingManagerOptions
 * @property {string} pairKey
 * @property {number} maxPairings
 * @property {number} pairWindowMin
 * @property {() => number} now
 * @property {import("./session.mjs").SessionStore} sessions
 */

/**
 * @typedef {object} PairingState
 * @property {number} pairedCount Successful pairings so far.
 * @property {number} reservedCount Pending gate calls counted as reservations.
 * @property {boolean} pairingClosed No further pairing in this process.
 * @property {boolean} burned Lockout tripped; session cleared.
 * @property {number} windowExpiresAt Epoch ms when the pair link stops working.
 * @property {boolean} sessionActive Whether a session cookie is currently valid.
 */

/**
 * @typedef {object} PairingManager
 * @property {(candidateKey: unknown) => { ok: true } | { ok: false, reason: "closed" | "expired" | "used" | "key" }} reserve
 * @property {() => void} rollback
 * @property {() => string} commit Mint a session after a successful gate `pair` call.
 * @property {() => void} closeForDone Stop accepting pairings after Done/unlock.
 * @property {() => void} burn Clear the session and close pairing for good.
 * @property {() => PairingState} getState
 */

/**
 * @param {PairingManagerOptions} options
 * @returns {PairingManager}
 */
export function createPairingManager(options) {
  const { pairKey, maxPairings, pairWindowMin, now, sessions } = options;
  const startedAt = now();
  const windowExpiresAt = startedAt + pairWindowMin * 60 * 1000;
  let pairedCount = 0;
  let reservedCount = 0;
  let pairingClosed = false;
  let burned = false;

  return {
    reserve(candidateKey) {
      if (pairingClosed) return { ok: false, reason: "closed" };
      if (now() >= windowExpiresAt) return { ok: false, reason: "expired" };
      if (pairedCount + reservedCount >= maxPairings) return { ok: false, reason: "used" };
      if (!pairingKeyMatches(candidateKey, pairKey)) return { ok: false, reason: "key" };
      reservedCount += 1;
      return { ok: true };
    },
    rollback() {
      if (reservedCount > 0) reservedCount -= 1;
    },
    commit() {
      if (reservedCount > 0) reservedCount -= 1;
      pairedCount += 1;
      return sessions.issue();
    },
    closeForDone() {
      pairingClosed = true;
    },
    burn() {
      pairingClosed = true;
      burned = true;
      sessions.clear();
    },
    getState() {
      return {
        pairedCount,
        reservedCount,
        pairingClosed,
        burned,
        windowExpiresAt,
        sessionActive: sessions.active(),
      };
    },
  };
}

/**
 * Verify a candidate pairing key against the boot key without consuming anything.
 *
 * Kept separate from `reserve` because only `reserve` may count a use; the server calls this
 * inside `reserve`'s key branch via the closure above. This helper exists so the comparison is
 * importable in isolation by tests.
 *
 * @param {unknown} candidate
 * @param {string} pairKey
 * @returns {boolean}
 */
export function pairingKeyMatches(candidate, pairKey) {
  return typeof candidate === "string" && secretsEqual(candidate, pairKey);
}
