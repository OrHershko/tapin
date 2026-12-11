/**
 * Vault gate shared context + code/passphrase unlock.
 *
 * Purpose: every local vault operation (enroll, unlock, passkey add/unlock/remove) runs through
 * this context so lockout counting, constant-time-ish padding, serialisation (`gateBusy`), file
 * access and secret zeroing exist in exactly one place.
 *
 * Invariants this module protects (PLAN §4/I5, I8, I9):
 * - Failures are indistinguishable: one 403 `{"error":"no"}`, padded to 2500 ms from request
 *   start; wrong passphrase, wrong code, wrong PRF, malformed shape and a dead gate all count the
 *   same (except "already locked out" and "busy", which count nothing but still pad).
 * - The TOTP counter is persisted BEFORE the unlock is forwarded; a failed write refuses.
 * - The third consecutive failure starts the persistent lockout and burns the pairing; the
 *   caller's `onBurn` closes the process so the supervisor tears the stack down.
 * - Code/passphrase/secret/key material never reaches the logger; buffers are zero-filled in
 *   `finally` blocks by the handlers.
 */

import fs from "node:fs";

import {
  PROFILE_FILE,
  PROFILE_SITE_TAG,
  TOTP_FILE,
  clearFailures,
  decryptTotpBlob,
  decryptVaultWithKey,
  genSecretBase32,
  isLockedOut,
  otpauthUri,
  readVaultFile,
  recordFailure,
  resolveVaultFile,
  rewriteTotpBlob,
  verifyTotp,
  writeVaultFile,
} from "../vault/index.mjs";
import { errorCode, parseBody, sitesOf } from "./vault-input.mjs";

/** Fixed padding applied to every local gate answer, in milliseconds. */
export const PAD_MS = 2500;

/** Issuer/account of the otpauth URI shown once at enrollment. */
export const OTP_ISSUER = "tapin";
export const OTP_ACCOUNT = "session-vault";

/**
 * @typedef {object} GateResult
 * @property {number} status HTTP status.
 * @property {Record<string, unknown>} json JSON body.
 * @property {boolean} [burn] The caller must burn the pairing after sending this answer.
 */

/**
 * @typedef {object} OpenedTotp
 * @property {string} secret
 * @property {number} lastCounter
 * @property {Buffer} key
 * @property {Buffer} salt
 */

/**
 * @typedef {object} VaultContextOptions
 * @property {string} vaultDir
 * @property {readonly string[]} siteIds
 * @property {() => number} now
 * @property {(ms: number) => Promise<void>} sleep
 * @property {(size: number) => Buffer} rng
 * @property {import("../logger.mjs").Logger} logger
 * @property {import("./proxy.mjs").GateClient} gate
 * @property {() => void} onUnlocked Called after a successful unlock (closes pairing).
 * @property {() => void} onBurn Called after the lockout-triggering failure was sent.
 */

/**
 * @typedef {object} VaultContext
 * @property {string} vaultDir
 * @property {readonly string[]} siteIds
 * @property {() => number} now
 * @property {(t0: number) => Promise<void>} pad
 * @property {() => boolean} begin
 * @property {() => void} end
 * @property {(t0: number, count: boolean) => Promise<GateResult>} refuse
 * @property {() => boolean} isLocked
 * @property {(passphrase: string) => OpenedTotp | null} openTotp
 * @property {(secret: string, counter: number, key: Buffer, salt: Buffer) => boolean} persistCounter
 * @property {(passphrase: string) => Buffer | null} readProfileKey
 * @property {() => boolean} enrolled
 * @property {() => boolean} profileExists
 * @property {() => boolean} enrollOpen
 * @property {() => string} ensureEnrollSecret
 * @property {() => string | null} pendingEnrollSecret
 * @property {() => void} clearEnrollSecret
 * @property {() => void} clearFailures
 * @property {() => void} markUnlocked
 * @property {() => void} burnNow
 * @property {() => { burned: boolean, gateBusy: boolean, enrollSecretPending: boolean }} getState
 * @property {import("./proxy.mjs").GateClient} gate
 * @property {import("../logger.mjs").Logger} logger
 */

/**
 * @param {string} vaultDir
 * @param {string} name
 * @param {import("../logger.mjs").Logger} logger
 * @returns {boolean}
 */
function fileExists(vaultDir, name, logger) {
  try {
    return fs.existsSync(resolveVaultFile(vaultDir, name));
  } catch (err) {
    logger.debug("vault file check failed", { code: errorCode(err) });
    return false;
  }
}

/**
 * @param {string} vaultDir
 * @param {string} passphrase
 * @returns {OpenedTotp | null}
 */
function openTotpFile(vaultDir, passphrase) {
  let buf;
  try {
    buf = readVaultFile(vaultDir, TOTP_FILE);
  } catch {
    return null;
  }
  let opened;
  try {
    opened = decryptTotpBlob(buf, passphrase);
  } catch {
    return null;
  }
  const secret = opened.obj.secret;
  const lastCounter = Number.isInteger(opened.obj.lastCounter) ? opened.obj.lastCounter : -1;
  if (typeof secret !== "string" || secret.length === 0 || lastCounter < -1) {
    opened.key.fill(0);
    return null;
  }
  return { secret, lastCounter, key: opened.key, salt: opened.salt };
}

/**
 * @param {string} vaultDir
 * @param {string} secret
 * @param {number} counter
 * @param {Buffer} key
 * @param {Buffer} salt
 * @param {import("../logger.mjs").Logger} logger
 * @returns {boolean}
 */
function persistCounterFile(vaultDir, secret, counter, key, salt, logger) {
  try {
    const blob = rewriteTotpBlob({ secret, lastCounter: counter }, key, salt);
    writeVaultFile(vaultDir, TOTP_FILE, blob);
    return true;
  } catch (err) {
    logger.error("totp counter persist failed", { code: errorCode(err) });
    return false;
  }
}

/**
 * @param {string} vaultDir
 * @param {string} passphrase
 * @returns {Buffer | null}
 */
function readProfileKeyFile(vaultDir, passphrase) {
  try {
    const opened = decryptVaultWithKey(
      readVaultFile(vaultDir, PROFILE_FILE),
      passphrase,
      PROFILE_SITE_TAG,
    );
    return opened.key;
  } catch {
    return null;
  }
}

/**
 * @param {string} vaultDir
 * @param {() => number} now
 * @param {import("../logger.mjs").Logger} logger
 * @returns {boolean}
 */
function lockedNow(vaultDir, now, logger) {
  try {
    return isLockedOut(vaultDir, now()) > 0;
  } catch (err) {
    logger.error("lockout read failed; treating as locked", { code: errorCode(err) });
    return true;
  }
}

/**
 * Record (optionally), pad and build the generic refusal.
 *
 * @param {VaultContext} ctx
 * @param {number} t0
 * @param {boolean} count
 * @returns {Promise<GateResult>}
 */
async function refuseAfter(ctx, t0, count) {
  let locked = false;
  if (count) {
    try {
      locked = recordFailure(ctx.vaultDir, ctx.now()).locked;
    } catch (err) {
      ctx.logger.error("lockout write failed; burning", { code: errorCode(err) });
      locked = true;
    }
  }
  await ctx.pad(t0);
  if (locked) ctx.logger.warn("unlock lockout reached; pairing burned");
  else ctx.logger.info("unlock refused");
  return { status: 403, json: { error: "no" }, burn: locked };
}

/**
 * @param {(size: number) => Buffer} rng
 * @returns {{ ensure: () => string, pending: () => string | null, clear: () => void, has: () => boolean }}
 */
function createEnrollBox(rng) {
  /** @type {string | null} */
  let secret = null;
  return {
    ensure() {
      if (secret === null) secret = genSecretBase32(rng);
      return secret;
    },
    pending: () => secret,
    clear() {
      secret = null;
    },
    has: () => secret !== null,
  };
}

/**
 * @param {VaultContextOptions} options
 * @returns {VaultContext}
 */
export function createVaultContext(options) {
  const { vaultDir, siteIds, now, sleep, rng, logger, gate, onUnlocked, onBurn } = options;
  const enroll = createEnrollBox(rng);
  let gateBusy = false;
  let burned = false;

  /** @type {VaultContext} */
  const ctx = {
    vaultDir,
    siteIds,
    now,
    gate,
    logger,
    async pad(t0) {
      await sleep(Math.max(0, PAD_MS - (now() - t0)));
    },
    begin() {
      if (burned || gateBusy) return false;
      gateBusy = true;
      return true;
    },
    end() {
      gateBusy = false;
    },
    refuse: (t0, count) => refuseAfter(ctx, t0, count),
    isLocked: () => lockedNow(vaultDir, now, logger),
    openTotp: (passphrase) => openTotpFile(vaultDir, passphrase),
    persistCounter: (secret, counter, key, salt) =>
      persistCounterFile(vaultDir, secret, counter, key, salt, logger),
    readProfileKey: (passphrase) => readProfileKeyFile(vaultDir, passphrase),
    enrolled: () => fileExists(vaultDir, TOTP_FILE, logger),
    profileExists: () => fileExists(vaultDir, PROFILE_FILE, logger),
    enrollOpen: () =>
      !fileExists(vaultDir, TOTP_FILE, logger) && !fileExists(vaultDir, PROFILE_FILE, logger),
    ensureEnrollSecret: () => enroll.ensure(),
    pendingEnrollSecret: () => enroll.pending(),
    clearEnrollSecret: () => enroll.clear(),
    clearFailures() {
      try {
        clearFailures(vaultDir);
      } catch (err) {
        logger.warn("clearing lockout counters failed", { code: errorCode(err) });
      }
    },
    markUnlocked: onUnlocked,
    burnNow() {
      if (burned) return;
      burned = true;
      enroll.clear();
      onBurn();
    },
    getState() {
      return { burned, gateBusy, enrollSecretPending: enroll.has() };
    },
  };
  return ctx;
}

/**
 * @param {unknown} body
 * @returns {boolean}
 */
function unlockShape(body) {
  if (typeof body !== "object" || body === null) return false;
  const candidate = /** @type {Record<string, unknown>} */ (body);
  const { code, passphrase } = candidate;
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return false;
  return typeof passphrase === "string" && passphrase.length >= 12 && passphrase.length <= 256;
}

/**
 * @param {VaultContext} ctx
 * @param {OpenedTotp} opened
 * @param {unknown} code
 * @returns {boolean} True when the code is fresh and its counter was persisted.
 */
function verifyAndPersist(ctx, opened, code) {
  try {
    const verified = verifyTotp(opened.secret, code, ctx.now(), opened.lastCounter);
    if (!verified.ok || verified.counter === null) return false;
    return ctx.persistCounter(opened.secret, verified.counter, opened.key, opened.salt);
  } finally {
    opened.key.fill(0);
  }
}

/**
 * Derive the 32-byte vault key and forward it to the gate; a dead gate is a failure, not a 500.
 *
 * @param {VaultContext} ctx
 * @param {string} passphrase
 * @param {string[]} sites
 * @returns {Promise<boolean>} True when the gate accepted the key.
 */
async function forwardProfileKey(ctx, passphrase, sites) {
  /** @type {Buffer | null} */
  let vaultKey = null;
  try {
    vaultKey = ctx.readProfileKey(passphrase);
    if (!vaultKey) return false;
    return await ctx.gate.forwardVaultKey(vaultKey, sites);
  } catch {
    return false;
  } finally {
    if (vaultKey) vaultKey.fill(0);
  }
}

/**
 * POST /unlock: lockout -> shape -> open totp -> verify + persist -> forward the vault key.
 *
 * @param {VaultContext} ctx
 * @param {string} raw
 * @returns {Promise<GateResult>}
 */
export async function handleUnlock(ctx, raw) {
  const t0 = ctx.now();
  if (!ctx.begin()) return ctx.refuse(t0, false);
  try {
    if (ctx.isLocked()) return await ctx.refuse(t0, false);
    const body = parseBody(raw);
    const sites = body ? sitesOf(body, ctx.siteIds) : null;
    if (!unlockShape(body) || !body || !sites) return await ctx.refuse(t0, true);
    const passphrase = /** @type {string} */ (body.passphrase);
    const opened = ctx.openTotp(passphrase);
    if (!opened) return await ctx.refuse(t0, true);
    if (!verifyAndPersist(ctx, opened, body.code)) return await ctx.refuse(t0, true);
    if (!(await forwardProfileKey(ctx, passphrase, sites))) return await ctx.refuse(t0, true);
    ctx.clearFailures();
    ctx.markUnlocked();
    await ctx.pad(t0);
    ctx.logger.info("vault unlocked");
    return { status: 200, json: { ok: 1 } };
  } finally {
    ctx.end();
  }
}

/**
 * Build the otpauth URI shown at enrollment.
 *
 * @param {string} secret
 * @returns {string}
 */
export function enrollUri(secret) {
  return otpauthUri(secret, OTP_ACCOUNT, OTP_ISSUER);
}
