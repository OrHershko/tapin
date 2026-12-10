/**
 * Passkey routes and mode probe (`GET /mode`, `POST /passkey-*`).
 *
 * Purpose: enroll/remove the optional WebAuthn PRF passkey and unlock with it. All crypto is the
 * frozen vault module's job (HKDF wrap/unwrap, AES-GCM); this file only validates shapes, does
 * the two-factor checks and moves bytes.
 *
 * Invariants this module protects (PLAN §4/I5, I8):
 * - Adding a passkey requires a fresh TOTP code AND the passphrase, and proves the passphrase
 *   opens `profile.vault` before anything is written.
 * - Only the unwrapped 32-byte vault key is forwarded to the gate (`/unlock-vaultkey`); the PRF
 *   output and salt never leave this process, and buffers are zero-filled in `finally`.
 * - A wrong PRF (or missing/tampered state) is one generic failure, identical to a wrong code.
 * - `mode` exposes only `{credentialId, rpId, prfSalt}`; never the wrapped key.
 */

import fs from "node:fs";

import {
  PASSKEY_FILE,
  parsePasskeyState,
  prfWrappingKey,
  readVaultFile,
  resolveVaultFile,
  unwrapVaultKey,
  verifyTotp,
  wrapVaultKey,
  writeVaultFile,
} from "../vault/index.mjs";
import { parseHostSpec } from "./boot.mjs";
import { errorCode, parseBody, sitesOf } from "./vault-input.mjs";

const CREDENTIAL_ID_RE = /^[A-Za-z0-9_-]{16,300}$/;
const RP_ID_RE = /^[a-z0-9.-]{1,253}$/i;
const MAX_B64 = 4096;

/**
 * @typedef {import("../vault/index.mjs").PasskeyState} PasskeyState
 * @typedef {import("./vault-gate.mjs").VaultContext} VaultContext
 * @typedef {import("./vault-gate.mjs").GateResult} GateResult
 * @typedef {import("./vault-gate.mjs").OpenedTotp} OpenedTotp
 */

/**
 * Read and shape-check `passkey.enc`; everything unexpected means "no passkey".
 *
 * @param {VaultContext} ctx
 * @returns {PasskeyState | null}
 */
export function readPasskeyState(ctx) {
  try {
    return parsePasskeyState(readVaultFile(ctx.vaultDir, PASSKEY_FILE).toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * GET /mode.
 *
 * @param {VaultContext} ctx
 * @returns {GateResult}
 */
export function handleMode(ctx) {
  const passkey = readPasskeyState(ctx);
  return {
    status: 200,
    json: {
      enrolled: ctx.enrolled(),
      passkey: passkey
        ? { credentialId: passkey.credentialId, rpId: passkey.rpId, prfSalt: passkey.prfSalt }
        : null,
    },
  };
}

/**
 * @param {unknown} value
 * @returns {Buffer | null}
 */
function base64(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_B64) return null;
  const buf = Buffer.from(value, "base64");
  return buf.length > 0 ? buf : null;
}

/**
 * @param {unknown} hostHeader
 * @returns {string} Bare hostname (brackets removed) or "".
 */
function hostnameOf(hostHeader) {
  const spec = parseHostSpec(hostHeader);
  if (!spec) return "";
  return spec.host.replace(/^\[|\]$/g, "");
}

/**
 * @param {unknown} body
 * @returns {boolean}
 */
function codePassShape(body) {
  if (typeof body !== "object" || body === null) return false;
  const candidate = /** @type {Record<string, unknown>} */ (body);
  if (typeof candidate.code !== "string" || !/^\d{6}$/.test(candidate.code)) return false;
  return (
    typeof candidate.passphrase === "string" &&
    candidate.passphrase.length >= 12 &&
    candidate.passphrase.length <= 256
  );
}

/**
 * @param {Record<string, unknown> | null} body
 * @param {Buffer | null} prf
 * @param {Buffer | null} salt
 * @param {string} hostHeader
 * @returns {boolean}
 */
function addShapeOk(body, prf, salt, hostHeader) {
  if (!body || !codePassShape(body)) return false;
  const credentialId = typeof body.credentialId === "string" ? body.credentialId : "";
  const rpId = typeof body.rpId === "string" ? body.rpId.toLowerCase() : "";
  return (
    CREDENTIAL_ID_RE.test(credentialId) &&
    prf !== null &&
    prf.length >= 32 &&
    salt !== null &&
    salt.length >= 16 &&
    RP_ID_RE.test(rpId) &&
    rpId === hostnameOf(hostHeader)
  );
}

/**
 * Verify the code, persist the counter, open the profile and write `passkey.enc`.
 *
 * @param {VaultContext} ctx
 * @param {Record<string, unknown>} body
 * @param {Buffer} prf
 * @param {Buffer} salt
 * @param {OpenedTotp} opened
 * @returns {boolean}
 */
function writePasskey(ctx, body, prf, salt, opened) {
  try {
    const verified = verifyTotp(opened.secret, body.code, ctx.now(), opened.lastCounter);
    if (
      !verified.ok ||
      verified.counter === null ||
      !ctx.persistCounter(opened.secret, verified.counter, opened.key, opened.salt)
    ) {
      return false;
    }
    const vaultKey = ctx.readProfileKey(/** @type {string} */ (body.passphrase));
    if (!vaultKey) return false;
    /** @type {Buffer | null} */
    let kek = null;
    try {
      kek = prfWrappingKey(prf, salt);
      const wrapped = wrapVaultKey(kek, vaultKey);
      const state = {
        v: 1,
        credentialId: /** @type {string} */ (body.credentialId),
        rpId: String(body.rpId).toLowerCase(),
        prfSalt: salt.toString("base64"),
        wrap: wrapped.toString("base64"),
        counter: Number.isInteger(body.counter) ? /** @type {number} */ (body.counter) : 0,
        createdAt: new Date(ctx.now()).toISOString(),
      };
      writeVaultFile(ctx.vaultDir, PASSKEY_FILE, Buffer.from(JSON.stringify(state), "utf8"));
      return true;
    } finally {
      vaultKey.fill(0);
      if (kek) kek.fill(0);
    }
  } catch (err) {
    ctx.logger.error("passkey add failed", { code: errorCode(err) });
    return false;
  }
}

/**
 * POST /passkey-add: code + passphrase once, then wrap the vault key under HKDF(PRF, salt).
 *
 * @param {VaultContext} ctx
 * @param {string} raw
 * @param {string} hostHeader
 * @returns {Promise<GateResult>}
 */
export async function handlePasskeyAdd(ctx, raw, hostHeader) {
  const t0 = ctx.now();
  if (!ctx.begin()) return ctx.refuse(t0, false);
  const body = parseBody(raw);
  const prf = body ? base64(body.prfOutput) : null;
  const salt = body ? base64(body.prfSalt) : null;
  try {
    if (ctx.isLocked()) return await ctx.refuse(t0, false);
    if (!addShapeOk(body, prf, salt, hostHeader)) return await ctx.refuse(t0, true);
    if (!ctx.profileExists()) return await ctx.refuse(t0, true);
    const opened = ctx.openTotp(/** @type {string} */ (body?.passphrase));
    if (!opened) return await ctx.refuse(t0, true);
    let ok = false;
    try {
      ok = writePasskey(
        ctx,
        /** @type {Record<string, unknown>} */ (body),
        /** @type {Buffer} */ (prf),
        /** @type {Buffer} */ (salt),
        opened,
      );
    } finally {
      opened.key.fill(0);
    }
    if (!ok) return await ctx.refuse(t0, true);
    ctx.clearFailures();
    await ctx.pad(t0);
    ctx.logger.info("passkey enrolled");
    return { status: 200, json: { ok: 1 } };
  } finally {
    zero(prf);
    zero(salt);
    ctx.end();
  }
}

/**
 * @param {PasskeyState | null} state
 * @param {Buffer | null} prf
 * @param {Buffer | null} salt
 * @param {string[] | null} sites
 * @param {Record<string, unknown> | null} body
 * @returns {boolean}
 */
function unlockShapeOk(state, prf, salt, sites, body) {
  return (
    state !== null &&
    prf !== null &&
    prf.length >= 32 &&
    salt !== null &&
    sites !== null &&
    body !== null
  );
}

/**
 * POST /passkey-unlock: PRF -> HKDF -> unwrap -> forward the 32-byte vault key.
 *
 * @param {VaultContext} ctx
 * @param {string} raw
 * @returns {Promise<GateResult>}
 */
export async function handlePasskeyUnlock(ctx, raw) {
  const t0 = ctx.now();
  if (!ctx.begin()) return ctx.refuse(t0, false);
  const body = parseBody(raw);
  const prf = body ? base64(body.prfOutput) : null;
  const state = readPasskeyState(ctx);
  const salt = state ? base64(state.prfSalt) : null;
  const sites = body ? sitesOf(body, ctx.siteIds) : null;
  try {
    if (ctx.isLocked()) return await ctx.refuse(t0, false);
    if (!unlockShapeOk(state, prf, salt, sites, body)) return await ctx.refuse(t0, true);
    const knownState = /** @type {PasskeyState} */ (state);
    const knownSites = /** @type {string[]} */ (sites);
    const knownBody = /** @type {Record<string, unknown>} */ (body);
    /** @type {Buffer | null} */
    let vaultKey = null;
    /** @type {Buffer | null} */
    let kek = null;
    try {
      try {
        kek = prfWrappingKey(prf, salt);
        vaultKey = unwrapVaultKey(kek, Buffer.from(knownState.wrap, "base64"));
      } catch {
        return await ctx.refuse(t0, true);
      }
      let forwarded = false;
      try {
        forwarded = await ctx.gate.forwardVaultKey(vaultKey, knownSites);
      } catch {
        forwarded = false; // a dead gate is a failed unlock, not a 500
      }
      if (!forwarded) return await ctx.refuse(t0, true);
      updateCounter(ctx, knownState, knownBody.counter);
    } finally {
      zero(vaultKey);
      zero(kek);
    }
    ctx.clearFailures();
    ctx.markUnlocked();
    await ctx.pad(t0);
    ctx.logger.info("vault unlocked with passkey");
    return { status: 200, json: { ok: 1 } };
  } finally {
    zero(prf);
    zero(salt);
    ctx.end();
  }
}

/**
 * The assertion counter is advisory (no public key is held): record it, never rely on it.
 *
 * @param {VaultContext} ctx
 * @param {PasskeyState} state
 * @param {unknown} counter
 * @returns {void}
 */
function updateCounter(ctx, state, counter) {
  if (!Number.isInteger(counter)) return;
  const next = /** @type {number} */ (counter);
  if (next <= (state.counter ?? 0)) return;
  try {
    const updated = { ...state, counter: next };
    writeVaultFile(ctx.vaultDir, PASSKEY_FILE, Buffer.from(JSON.stringify(updated), "utf8"));
  } catch (err) {
    ctx.logger.debug("passkey counter update failed", { code: errorCode(err) });
  }
}

/**
 * POST /passkey-remove: code + passphrase, then delete `passkey.enc` and its backup.
 *
 * @param {VaultContext} ctx
 * @param {string} raw
 * @returns {Promise<GateResult>}
 */
export async function handlePasskeyRemove(ctx, raw) {
  const t0 = ctx.now();
  if (!ctx.begin()) return ctx.refuse(t0, false);
  try {
    if (ctx.isLocked()) return await ctx.refuse(t0, false);
    const body = parseBody(raw);
    if (!codePassShape(body) || !body) return await ctx.refuse(t0, true);
    const opened = ctx.openTotp(/** @type {string} */ (body.passphrase));
    if (!opened) return await ctx.refuse(t0, true);
    let ok = false;
    try {
      const verified = verifyTotp(opened.secret, body.code, ctx.now(), opened.lastCounter);
      ok =
        verified.ok &&
        verified.counter !== null &&
        ctx.persistCounter(opened.secret, verified.counter, opened.key, opened.salt);
    } finally {
      opened.key.fill(0);
    }
    if (!ok) return await ctx.refuse(t0, true);
    deletePasskey(ctx);
    ctx.clearFailures();
    await ctx.pad(t0);
    ctx.logger.info("passkey removed");
    return { status: 200, json: { ok: 1 } };
  } finally {
    ctx.end();
  }
}

/**
 * @param {VaultContext} ctx
 * @returns {void}
 */
function deletePasskey(ctx) {
  for (const name of [PASSKEY_FILE, `${PASSKEY_FILE}.bak`]) {
    try {
      fs.rmSync(resolveVaultFile(ctx.vaultDir, name), { force: true });
    } catch (err) {
      ctx.logger.warn("passkey file delete failed", { code: errorCode(err) });
    }
  }
}

/**
 * @param {Buffer | null} buf
 * @returns {void}
 */
function zero(buf) {
  if (buf) buf.fill(0);
}
