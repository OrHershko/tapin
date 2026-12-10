/**
 * DEV-ONLY fixture generator for vault compatibility tests.
 *
 * This script is NOT imported by the test suite and is not part of the runtime package. It uses
 * the read-only legacy implementation (`legacy/remote_vault.mjs`) to write real legacy-format
 * blobs into this directory, then verifies the other direction: blobs produced by the new
 * `src/vault` code are decrypted by the legacy code.
 *
 * Run from the repository root after changing either implementation:
 *   node test/fixtures/vault/generate-from-legacy.mjs
 *
 * Inputs are fixed (test passphrase, profile payload, TOTP secret, PRF output/salt, clock), but
 * salts and IVs are random by design, so re-running rewrites the committed blobs with fresh
 * randomness. Tests compare decrypted content to `fixture-data.json`, not blob bytes.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as next from "../../../src/vault/index.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LEGACY_URL = new URL("../../../legacy/remote_vault.mjs", import.meta.url).href;

/**
 * The subset of the legacy module this script calls.
 *
 * @typedef {object} LegacyVault
 * @property {(obj: unknown, passphrase: string, siteTag?: string) => Buffer} encryptVault
 * @property {(buf: Buffer, passphrase: string, siteTag?: string) => unknown} decryptVault
 * @property {(buf: Buffer, passphrase: string, siteTag?: string) => {obj: unknown, key: Buffer, salt: Buffer}} decryptVaultWithKey
 * @property {(obj: unknown, passphrase: string) => Buffer} encryptTotpBlob
 * @property {(buf: Buffer, passphrase: string) => {obj: unknown, key: Buffer, salt: Buffer}} decryptTotpBlob
 * @property {(prfOutput: Buffer, prfSalt: Buffer) => Buffer} prfWrappingKey
 * @property {(kek: Buffer, vaultKey: Buffer) => Buffer} wrapVaultKey
 * @property {(kek: Buffer, buf: Buffer) => Buffer} unwrapVaultKey
 * @property {(dir: string, now?: number) => {locked: boolean, until: number}} recordFailure
 * @property {(dir: string) => {fails: number, until: number, lockouts: number}} lockoutState
 */

/** @type {LegacyVault} */
const legacy = await import(LEGACY_URL);

const PASSPHRASE = "correct horse battery staple tapin-test";
const FINGERPRINT = {
  navigator: {
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:135.0) Gecko/20100101 Firefox/135.0",
    hardwareConcurrency: 8,
  },
  screen: { width: 1920, height: 1080 },
};
const PROFILE = {
  cookies: [
    {
      name: "sid",
      value: "legacy-cookie-value",
      domain: ".example.com",
      path: "/",
      expires: 4102444800,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    },
    {
      name: "pref",
      value: "blue",
      domain: "login.example.org",
      path: "/",
      expires: -1,
      httpOnly: false,
      secure: true,
      sameSite: "Lax",
    },
  ],
  origins: [
    { origin: "https://www.example.com", localStorage: [{ name: "theme", value: "dark" }] },
    { origin: "https://www.example.org", localStorage: [{ name: "beta", value: "1" }] },
  ],
  fingerprint: FINGERPRINT,
};
const TOTP_PAYLOAD = {
  secret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
  lastCounter: 12345,
};
const PRF_OUTPUT = Buffer.from(
  "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff",
  "hex",
);
const PRF_SALT = Buffer.from(
  "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20",
  "hex",
);
const LOCKOUT_NOW = 1767225600000; // 2026-01-01T00:00:00.000Z, fixed clock
const PASSKEY_META = {
  credentialId: "AbCdEfGhIjKlMnOpQrSt",
  rpId: "vault.example.test",
  counter: 3,
  createdAt: "2026-01-01T00:00:00.000Z",
};

/**
 * @param {string} name
 * @param {Buffer} buf
 * @returns {void}
 */
function writeFixture(name, buf) {
  fs.writeFileSync(path.join(HERE, name), buf, { mode: 0o600 });
}

/**
 * @returns {void}
 */
function writeLegacyBlobs() {
  writeFixture("profile.vault", legacy.encryptVault(PROFILE, PASSPHRASE, "profile"));
  writeFixture("profile-untagged.vault", legacy.encryptVault(PROFILE, PASSPHRASE));
  writeFixture("totp.enc", legacy.encryptTotpBlob(TOTP_PAYLOAD, PASSPHRASE));

  const opened = legacy.decryptVaultWithKey(
    fs.readFileSync(path.join(HERE, "profile.vault")),
    PASSPHRASE,
    "profile",
  );
  const kek = legacy.prfWrappingKey(PRF_OUTPUT, PRF_SALT);
  const wrap = legacy.wrapVaultKey(kek, opened.key);
  const passkeyState = { v: 1, ...PASSKEY_META, prfSalt: PRF_SALT.toString("base64") };
  writeFixture(
    "passkey.enc",
    Buffer.from(JSON.stringify({ ...passkeyState, wrap: wrap.toString("base64") }), "utf8"),
  );
  opened.key.fill(0);
  kek.fill(0);
}

/**
 * @param {string} name
 * @param {number} failures
 * @returns {{fails: number, until: number, lockouts: number}}
 */
function writeLockoutFixture(name, failures) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapin-fixture-lock-"));
  try {
    for (let index = 0; index < failures; index += 1) legacy.recordFailure(dir, LOCKOUT_NOW);
    const state = legacy.lockoutState(dir);
    writeFixture(name, fs.readFileSync(path.join(dir, "lockout.json")));
    return state;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * New-code blobs must still decrypt with the legacy implementation.
 *
 * @returns {void}
 */
function verifyNewToLegacy() {
  const profileBlob = next.encryptVault(PROFILE, PASSPHRASE, "profile");
  assert.deepEqual(legacy.decryptVault(profileBlob, PASSPHRASE, "profile"), PROFILE);

  const totpBlob = next.encryptTotpBlob(TOTP_PAYLOAD, PASSPHRASE);
  assert.deepEqual(legacy.decryptTotpBlob(totpBlob, PASSPHRASE).obj, TOTP_PAYLOAD);

  const key = Buffer.alloc(32, 0x2a);
  const wrapped = next.wrapVaultKey(next.prfWrappingKey(PRF_OUTPUT, PRF_SALT), key);
  const kek = legacy.prfWrappingKey(PRF_OUTPUT, PRF_SALT);
  assert.ok(legacy.unwrapVaultKey(kek, wrapped).equals(key));
  kek.fill(0);
  key.fill(0);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapin-fixture-new-lock-"));
  try {
    next.recordFailure(dir, LOCKOUT_NOW);
    next.recordFailure(dir, LOCKOUT_NOW);
    const locked = next.recordFailure(dir, LOCKOUT_NOW);
    assert.equal(locked.locked, true);
    assert.deepEqual(legacy.lockoutState(dir), {
      fails: 0,
      until: LOCKOUT_NOW + 15 * 60 * 1000,
      lockouts: 1,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log("new -> legacy: vault ok, totp ok, passkey wrap ok, lockout ok");
}

const lockout = writeLockoutFixture("lockout.fixture", 3);
const lockoutTwoFails = writeLockoutFixture("lockout-2fails.fixture", 2);
writeLegacyBlobs();

const fixtureData = {
  passphrase: PASSPHRASE,
  profileSiteTag: "profile",
  profile: PROFILE,
  totp: TOTP_PAYLOAD,
  prfOutput: PRF_OUTPUT.toString("base64"),
  passkey: {
    ...PASSKEY_META,
    prfSalt: PRF_SALT.toString("base64"),
  },
  lockoutNow: LOCKOUT_NOW,
  lockout,
  lockoutTwoFails,
};
writeFixture("fixture-data.json", Buffer.from(JSON.stringify(fixtureData, null, 2) + "\n", "utf8"));

verifyNewToLegacy();
for (const name of [
  "profile.vault",
  "profile-untagged.vault",
  "totp.enc",
  "passkey.enc",
  "lockout.fixture",
  "lockout-2fails.fixture",
  "fixture-data.json",
]) {
  console.log(`legacy -> fixture: ${name} (${fs.statSync(path.join(HERE, name)).size} bytes)`);
}
