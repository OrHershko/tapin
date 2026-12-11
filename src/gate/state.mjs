/**
 * Gate session state and its transitions (PLAN §4/I2, §5.5).
 *
 * Purpose: hold everything that belongs to one gate process: the unlock phase, the selected
 * sites, the decrypted-key handles, the restored profile used for merge-on-save, and the
 * counters the status route exposes.
 *
 * Invariants this module protects:
 * - before unlock the phase is `locked` and there is no session, selection or key;
 * - while an unlock is in flight the phase stays `locked` and `unlocking` is true, so no
 *   route can observe a half-open window;
 * - `done` only changes agent visibility, never the unlock window;
 * - a restored session sets `loggedIn` for the phone but never opens the agent routes;
 * - `pair` re-locks the agent routes but never invent a browser;
 * - key material is only ever zeroed here, and only once.
 */

/**
 * @typedef {"locked" | "unlocking" | "unlocked"} GatePhase
 */

/**
 * Persisted profile shape used for merge-on-save.
 *
 * @typedef {object} ProfileBase
 * @property {import("../vault/profile.mjs").StoredCookie[]} cookies
 * @property {import("../vault/profile.mjs").StoredOrigin[]} origins
 * @property {import("../vault/profile.mjs").Fingerprint} [fingerprint]
 */

/**
 * @typedef {object} GateState
 * @property {GatePhase} phase
 * @property {boolean} unlocking
 * @property {string[]} selected
 * @property {number} expiresAt
 * @property {number} doneCount
 * @property {string | null} doneAt
 * @property {boolean} loggedIn
 * @property {boolean} agentGate
 * @property {boolean} doneOnce
 * @property {number} taps
 * @property {import("./engine/types.mjs").Session | null} session
 * @property {Buffer | null} vaultKey
 * @property {Buffer | null} vaultSalt
 * @property {ProfileBase | null} baseState
 * @property {import("./engine/types.mjs").Fingerprint | null} fingerprint
 * @property {boolean} closing
 * @property {number} pairGen
 */

/** @returns {GateState} A fresh, locked state. */
export function createGateState() {
  return {
    phase: "locked",
    unlocking: false,
    selected: [],
    expiresAt: 0,
    doneCount: 0,
    doneAt: null,
    loggedIn: false,
    agentGate: false,
    doneOnce: false,
    taps: 0,
    session: null,
    vaultKey: null,
    vaultSalt: null,
    baseState: null,
    fingerprint: null,
    closing: false,
    pairGen: 0,
  };
}

/**
 * @param {GateState} state
 * @returns {boolean} True only after the owner pressed Done.
 */
export function agentOpen(state) {
  return state.phase === "unlocked" && state.agentGate;
}

/**
 * @param {GateState} state
 * @returns {"locked" | "unlocked"} The wire value of `status.state`.
 */
export function wireState(state) {
  return state.phase === "unlocked" ? "unlocked" : "locked";
}

/**
 * @param {GateState} state
 * @param {readonly string[]} sites
 * @returns {void}
 */
export function setSelection(state, sites) {
  state.selected = [...sites];
}

/**
 * Commit a successful unlock. The caller has already verified key, browser and state.
 *
 * @param {GateState} state
 * @param {object} input
 * @param {import("./engine/types.mjs").Session} input.session
 * @param {Buffer} input.vaultKey
 * @param {Buffer} input.vaultSalt
 * @param {ProfileBase} input.baseState
 * @param {import("./engine/types.mjs").Fingerprint | null} input.fingerprint
 * @param {readonly string[]} input.selected
 * @param {number} input.restored Number of cookies actually restored (status only)
 * @param {number} input.expiresAt Epoch ms of the unlock-window hard stop
 * @returns {void}
 */
export function markUnlocked(state, input) {
  state.phase = "unlocked";
  state.unlocking = false;
  state.session = input.session;
  state.vaultKey = input.vaultKey;
  state.vaultSalt = input.vaultSalt;
  state.baseState = input.baseState;
  state.fingerprint = input.fingerprint;
  state.selected = [...input.selected];
  // I2: Done is always required. Restored cookies only describe the session in `status`;
  // they must never open an agent route before the owner has pressed Done.
  state.agentGate = false;
  state.loggedIn = input.restored > 0;
  state.doneOnce = true;
  state.expiresAt = input.expiresAt;
}

/**
 * A new pairing re-locks the agent routes and drops any browser state of the current window.
 * In vault mode this is only reachable before the first unlock (doneOnce is false).
 *
 * @param {GateState} state
 * @returns {void}
 */
export function markPair(state) {
  state.pairGen += 1;
  state.phase = "locked";
  state.unlocking = false;
  state.loggedIn = false;
  state.agentGate = false;
  state.expiresAt = 0;
  state.selected = [];
}

/**
 * Apply the owner's Done press.
 *
 * @param {GateState} state
 * @param {number} now Epoch ms.
 * @returns {void}
 */
export function markDone(state, now) {
  state.agentGate = true;
  state.loggedIn = true;
  state.doneOnce = true;
  state.doneCount += 1;
  state.doneAt = new Date(now).toISOString();
}

/**
 * Manual login: the owner is about to type credentials, so the agent routes close again.
 *
 * @param {GateState} state
 * @returns {void}
 */
export function markLogin(state) {
  state.agentGate = false;
  state.loggedIn = false;
}

/**
 * Drop every secret handle. Safe to call more than once.
 *
 * @param {GateState} state
 * @returns {void}
 */
export function zeroKeys(state) {
  if (state.vaultKey) state.vaultKey.fill(0);
  state.vaultKey = null;
  state.vaultSalt = null;
  state.baseState = null;
}

/**
 * Snapshot for `GET status` and the library `getState()` (docs/api.md §2.4 field names).
 *
 * @param {GateState} state
 * @param {object} extras
 * @param {string} extras.host
 * @param {string} extras.title
 * @param {string | null} extras.fp
 * @param {boolean} extras.vault
 * @param {number} extras.captured
 * @param {object} [options]
 * @param {boolean} [options.maskActivity] True for the agent role while the agent gate is
 *   closed: `taps` and `loggedIn` are owner activity and must not leak to the agent (the
 *   tap count can reveal e.g. how many digits were entered on an on-screen keypad). The
 *   phone role and the local `getState()` handle always pass false and keep the true values.
 * @returns {Record<string, unknown>}
 */
export function statusPayload(state, extras, options = {}) {
  const mask = options.maskActivity === true;
  return {
    host: extras.host,
    title: extras.title,
    fp: extras.fp,
    loggedIn: mask ? false : state.loggedIn,
    captured: extras.captured,
    taps: mask ? 0 : state.taps,
    state: wireState(state),
    doneCount: state.doneCount,
    doneAt: state.doneAt,
    agent: agentOpen(state) ? "open" : "locked",
    expiresAt: state.phase === "unlocked" ? new Date(state.expiresAt).toISOString() : null,
    vault: extras.vault,
    sites: [...state.selected],
  };
}
