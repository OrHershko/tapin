/**
 * Enrollment routes (`GET /enroll`, `POST /enroll`).
 *
 * Purpose: create the encrypted vault on first run: a TOTP secret + passphrase, written as
 * `totp.enc` and an empty `profile.vault`.
 *
 * Invariants this module protects (PLAN §4/I5):
 * - The secret exists in memory only, is generated once per process, and is never written before
 *   the first valid code; no log line contains it.
 * - Enrollment is refused when either file already exists, so a deleted `totp.enc` cannot
 *   silently replace a saved profile.
 * - A weak/mismatched passphrase answers 400 and is not counted as an unlock failure; a bad code
 *   counts and is padded exactly like an unlock failure.
 * - `totp.enc` is written first, then the empty profile; a failed profile write rolls the TOTP
 *   file back.
 */

import fs from "node:fs";

import {
  PROFILE_FILE,
  PROFILE_SITE_TAG,
  TOTP_FILE,
  encryptTotpBlob,
  encryptVault,
  resolveVaultFile,
  verifyTotp,
  writeVaultFile,
} from "../vault/index.mjs";
import { enrollUri } from "./vault-gate.mjs";
import { errorCode, parseBody, strongPass } from "./vault-input.mjs";

/**
 * @param {import("./vault-gate.mjs").VaultContext} ctx
 * @returns {import("./vault-gate.mjs").GateResult}
 */
export function handleEnrollGet(ctx) {
  if (!ctx.enrollOpen()) return { status: 404, json: { error: "no" } };
  if (ctx.isLocked()) return { status: 403, json: { error: "no" } };
  const secret = ctx.ensureEnrollSecret();
  return { status: 200, json: { secret, uri: enrollUri(secret) } };
}

/**
 * @param {Record<string, unknown> | null} body
 * @returns {boolean}
 */
function enrollShapeOk(body) {
  if (!body) return false;
  return (
    typeof body.code === "string" &&
    typeof body.passphrase === "string" &&
    typeof body.passphrase2 === "string"
  );
}

/**
 * Write `totp.enc` then the empty profile; roll the TOTP file back if the profile write fails.
 *
 * @param {import("./vault-gate.mjs").VaultContext} ctx
 * @param {string} secret
 * @param {string} passphrase
 * @param {number} counter
 * @returns {boolean}
 */
function writeEnrollment(ctx, secret, passphrase, counter) {
  try {
    writeVaultFile(
      ctx.vaultDir,
      TOTP_FILE,
      encryptTotpBlob({ secret, lastCounter: counter }, passphrase),
    );
    try {
      writeVaultFile(
        ctx.vaultDir,
        PROFILE_FILE,
        encryptVault({ cookies: [], origins: [] }, passphrase, PROFILE_SITE_TAG),
      );
    } catch (err) {
      removeIfPresent(ctx.vaultDir, TOTP_FILE);
      removeIfPresent(ctx.vaultDir, `${TOTP_FILE}.bak`);
      throw err;
    }
    return true;
  } catch (err) {
    ctx.logger.error("enrollment write failed", { code: errorCode(err) });
    return false;
  }
}

/**
 * @param {import("./vault-gate.mjs").VaultContext} ctx
 * @param {string} raw
 * @returns {Promise<import("./vault-gate.mjs").GateResult>}
 */
export async function handleEnrollPost(ctx, raw) {
  const t0 = ctx.now();
  if (!ctx.begin()) return ctx.refuse(t0, false);
  try {
    if (!ctx.enrollOpen() || !ctx.pendingEnrollSecret()) return await ctx.refuse(t0, false);
    if (ctx.isLocked()) return await ctx.refuse(t0, false);
    const body = parseBody(raw);
    if (!enrollShapeOk(body)) return await ctx.refuse(t0, true);
    const parsed = /** @type {Record<string, unknown>} */ (body);
    if (parsed.passphrase !== parsed.passphrase2 || !strongPass(parsed.passphrase)) {
      await ctx.pad(t0);
      return { status: 400, json: { error: "weak" } };
    }
    const secret = /** @type {string} */ (ctx.pendingEnrollSecret());
    const verified = verifyTotp(secret, parsed.code, ctx.now(), -1);
    if (!verified.ok || verified.counter === null) return await ctx.refuse(t0, true);
    if (
      !writeEnrollment(ctx, secret, /** @type {string} */ (parsed.passphrase), verified.counter)
    ) {
      await ctx.pad(t0);
      return { status: 500, json: { error: "store" } };
    }
    ctx.clearEnrollSecret();
    ctx.clearFailures();
    await ctx.pad(t0);
    ctx.logger.info("vault enrolled");
    return { status: 200, json: { ok: 1 } };
  } finally {
    ctx.end();
  }
}

/**
 * @param {string} dir
 * @param {string} name
 * @returns {void}
 */
function removeIfPresent(dir, name) {
  try {
    fs.rmSync(resolveVaultFile(dir, name), { force: true });
  } catch {
    // Best effort rollback: the original write error is the one reported to the caller.
  }
}
