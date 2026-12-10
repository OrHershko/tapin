/**
 * Enrollment/unlock helpers for the vault-gate tests.
 */

import {
  PROFILE_FILE,
  PROFILE_SITE_TAG,
  TOTP_FILE,
  decryptTotpBlob,
  decryptVault,
  readVaultFile,
  totp,
} from "../../src/vault/index.mjs";
import { get, json, pair, post, PASSPHRASE } from "./helpers.mjs";

/**
 * @typedef {import("./helpers.mjs").UiFixture} UiFixture
 * @typedef {{ cookie: string, secret: string, counter: number }} Enrolled
 */

/**
 * Pair, fetch the enroll secret and enroll with the public test passphrase.
 *
 * @param {UiFixture} fx
 * @param {string} [passphrase]
 * @returns {Promise<Enrolled>}
 */
export async function enroll(fx, passphrase = PASSPHRASE) {
  const cookie = await pair(fx.port);
  const response = await get(fx.port, cookie, "enroll");
  if (response.status !== 200) throw new Error(`enroll GET failed: ${response.status}`);
  const secret = String(json(response).secret);
  const code = totp(secret, fx.clock.now());
  const created = await post(fx.port, cookie, "enroll", {
    code,
    passphrase,
    passphrase2: passphrase,
  });
  if (created.status !== 200) throw new Error(`enroll POST failed: ${created.status}`);
  return { cookie, secret, counter: Math.floor(fx.clock.now() / 1000 / 30) };
}

/**
 * @param {UiFixture} fx
 * @param {string} secret
 * @param {number} steps Steps from the current clock (can be negative).
 * @returns {string}
 */
export function codeAt(fx, secret, steps) {
  return totp(secret, fx.clock.now() + steps * 30000);
}

/**
 * @param {string} dir
 * @param {string} passphrase
 * @returns {{ secret: string, lastCounter: number }}
 */
export function readTotp(dir, passphrase = PASSPHRASE) {
  const opened = decryptTotpBlob(readVaultFile(dir, TOTP_FILE), passphrase);
  opened.key.fill(0);
  return { secret: opened.obj.secret, lastCounter: opened.obj.lastCounter };
}

/**
 * @param {string} dir
 * @returns {{ cookies: unknown[], origins: unknown[] }}
 */
export function readProfile(dir) {
  return decryptVault(readVaultFile(dir, PROFILE_FILE), PASSPHRASE, PROFILE_SITE_TAG);
}

/**
 * Wait (real time) until `predicate` is true, for request-scheduling tests only.
 *
 * @param {() => boolean} predicate
 * @param {number} [timeoutMs]
 * @returns {Promise<void>}
 */
export async function waitUntil(predicate, timeoutMs = 1000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitUntil timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
