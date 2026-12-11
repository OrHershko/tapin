import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  decryptTotpBlob,
  decryptVault,
  decryptVaultWithKey,
  decryptVaultWithRawKey,
  isLockedOut,
  lockoutState,
  parsePasskeyState,
  PASSKEY_GENERIC,
  prfWrappingKey,
  recordFailure,
  unwrapVaultKey,
} from "../../src/vault/index.mjs";

/**
 * @typedef {object} FixtureData
 * @property {string} passphrase
 * @property {string} profileSiteTag
 * @property {unknown} profile
 * @property {unknown} totp
 * @property {string} prfOutput
 * @property {{
 *   credentialId: string,
 *   rpId: string,
 *   counter: number,
 *   createdAt: string,
 *   prfSalt: string
 * }} passkey
 * @property {number} lockoutNow
 * @property {{fails: number, until: number, lockouts: number}} lockout
 * @property {{fails: number, until: number, lockouts: number}} lockoutTwoFails
 */

const FIXTURE_DIR = new URL("../fixtures/vault/", import.meta.url);
/** @type {FixtureData} */
const DATA = JSON.parse(fs.readFileSync(new URL("fixture-data.json", FIXTURE_DIR), "utf8"));
/** @param {string} name */
const read = (name) => fs.readFileSync(new URL(name, FIXTURE_DIR));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "tapin-vault-compat-"));
/** @param {string} dir */
const rm = (dir) => fs.rmSync(dir, { recursive: true, force: true });

test("format-v1 profile.vault decrypts with the new code (tagged and old untagged layout)", () => {
  const blob = read("profile.vault");
  assert.equal(blob.subarray(0, 5).toString(), "RVLT1");
  const opened = decryptVaultWithKey(blob, DATA.passphrase, DATA.profileSiteTag);
  assert.deepEqual(opened.obj, DATA.profile);
  assert.equal(opened.key.length, 32);
  assert.equal(opened.salt.length, 16);
  assert.throws(() => decryptVault(blob, DATA.passphrase, "other-tag"), {
    name: "VaultError",
    code: "VAULT_ERROR",
  });
  opened.key.fill(0);

  const untagged = read("profile-untagged.vault");
  assert.deepEqual(decryptVault(untagged, DATA.passphrase), DATA.profile);
  assert.throws(() => decryptVault(untagged, DATA.passphrase, DATA.profileSiteTag), {
    name: "VaultError",
  });
});

test("format-v1 totp.enc decrypts; its key is NOT the vault key (I5 salt trap)", () => {
  const profileBlob = read("profile.vault");
  const vaultOpen = decryptVaultWithKey(profileBlob, DATA.passphrase, DATA.profileSiteTag);
  const totpOpen = decryptTotpBlob(read("totp.enc"), DATA.passphrase);
  assert.deepEqual(totpOpen.obj, DATA.totp);
  assert.notDeepEqual(vaultOpen.salt, totpOpen.salt);
  assert.equal(vaultOpen.key.equals(totpOpen.key), false);
  assert.throws(() => decryptVaultWithRawKey(profileBlob, totpOpen.key, DATA.profileSiteTag), {
    name: "VaultError",
    code: "VAULT_ERROR",
  });
  vaultOpen.key.fill(0);
  totpOpen.key.fill(0);
});

test("format-v1 passkey.enc wrap opens the vault key that decrypts profile.vault", () => {
  const state = parsePasskeyState(read("passkey.enc").toString("utf8"));
  assert.ok(state);
  assert.equal(state.credentialId, DATA.passkey.credentialId);
  assert.equal(state.rpId, DATA.passkey.rpId);
  assert.equal(state.counter, DATA.passkey.counter);
  assert.equal(state.createdAt, DATA.passkey.createdAt);
  assert.equal(state.prfSalt, DATA.passkey.prfSalt);

  const prfSalt = Buffer.from(state.prfSalt, "base64");
  const prf = Buffer.from(DATA.prfOutput, "base64");
  const wrapped = Buffer.from(state.wrap, "base64");
  const kek = prfWrappingKey(prf, prfSalt);
  const vaultKey = unwrapVaultKey(kek, wrapped);
  assert.deepEqual(
    decryptVaultWithRawKey(read("profile.vault"), vaultKey, DATA.profileSiteTag).obj,
    DATA.profile,
  );

  const wrongKek = prfWrappingKey(Buffer.alloc(32, 0xff), prfSalt);
  assert.throws(() => unwrapVaultKey(wrongKek, wrapped), {
    name: "AuthError",
    code: "AUTH_ERROR",
    message: PASSKEY_GENERIC,
  });
  const tampered = Buffer.from(wrapped);
  tampered[0] ^= 1;
  assert.throws(() => unwrapVaultKey(kek, tampered), { message: PASSKEY_GENERIC });

  kek.fill(0);
  wrongKek.fill(0);
  vaultKey.fill(0);
});

test("format-v1 lockout.json is read by the new store and continues the back-off", () => {
  const lockedDir = tmp();
  const twoFailsDir = tmp();
  try {
    fs.copyFileSync(new URL("lockout.fixture", FIXTURE_DIR), path.join(lockedDir, "lockout.json"));
    assert.deepEqual(lockoutState(lockedDir), DATA.lockout);
    assert.equal(isLockedOut(lockedDir, DATA.lockoutNow), 15 * 60 * 1000);
    assert.equal(isLockedOut(lockedDir, DATA.lockout.until), 0);

    fs.copyFileSync(
      new URL("lockout-2fails.fixture", FIXTURE_DIR),
      path.join(twoFailsDir, "lockout.json"),
    );
    assert.deepEqual(lockoutState(twoFailsDir), DATA.lockoutTwoFails);
    const result = recordFailure(twoFailsDir, DATA.lockoutNow);
    assert.equal(result.locked, true);
    assert.deepEqual(lockoutState(twoFailsDir), DATA.lockout);
  } finally {
    rm(lockedDir);
    rm(twoFailsDir);
  }
});
