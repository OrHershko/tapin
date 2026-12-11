import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { deriveKey, decryptVaultWithRawKey, encryptVaultWithKey } from "../../src/vault/crypto.mjs";
import {
  parsePasskeyState,
  PASSKEY_FILE,
  PASSKEY_GENERIC,
  prfWrappingKey,
  unwrapVaultKey,
  wrapVaultKey,
} from "../../src/vault/passkey.mjs";

const PASS = "correct horse battery staple test!";
const passkeyError = { name: "AuthError", code: "AUTH_ERROR", message: PASSKEY_GENERIC };
const salt = crypto.randomBytes(16);
const vaultKey = deriveKey(PASS, salt);

test("PRF: same output and salt give the same wrapping key; a different output does not", () => {
  const output = crypto.randomBytes(32);
  const prfSalt = crypto.randomBytes(32);
  const first = prfWrappingKey(output, prfSalt);
  const second = prfWrappingKey(Buffer.from(output), Buffer.from(prfSalt));
  assert.equal(first.length, 32);
  assert.ok(first.equals(second));
  const other = prfWrappingKey(crypto.randomBytes(32), prfSalt);
  assert.ok(!first.equals(other));
  first.fill(0);
  second.fill(0);
  other.fill(0);
});

test("the HKDF info is the frozen format-v1 value (exact bytes)", () => {
  const prf = Buffer.from("00112233445566778899aabbccddeeff".repeat(2), "hex");
  const prfSalt = Buffer.from("fedcba9876543210fedcba9876543210", "hex");
  // Frozen on-disk format v1: changing these bytes orphans every existing passkey.enc.
  const frozenInfoHex = "6167656e7472792d706173736b65792d7631";
  const expected = Buffer.from(
    crypto.hkdfSync("sha256", prf, prfSalt, Buffer.from(frozenInfoHex, "hex"), 32),
  );
  const derived = prfWrappingKey(prf, prfSalt);
  assert.equal(derived.toString("hex"), expected.toString("hex"));
  assert.equal(
    derived.toString("hex"),
    "b40102cfae01ee358d07a297e5ac3b518684484e1776cee4b13c10963be2c579",
  );
});

test("PRF: a short or missing output/salt is refused", () => {
  assert.throws(() => prfWrappingKey(crypto.randomBytes(31), crypto.randomBytes(32)), passkeyError);
  assert.throws(() => prfWrappingKey(null, crypto.randomBytes(32)), passkeyError);
  assert.throws(() => prfWrappingKey(crypto.randomBytes(32), Buffer.alloc(8)), passkeyError);
  assert.throws(() => prfWrappingKey(crypto.randomBytes(32), "salt"), passkeyError);
});

test("wrap -> unwrap round-trips the vault key", () => {
  const kek = prfWrappingKey(crypto.randomBytes(32), crypto.randomBytes(32));
  const wrapped = wrapVaultKey(kek, vaultKey);
  assert.equal(wrapped.length, 12 + 16 + 32);
  assert.ok(unwrapVaultKey(kek, wrapped).equals(vaultKey));
  kek.fill(0);
});

test("a wrong PRF, a tampered blob and a truncated blob fail with the same generic error", () => {
  const kek = prfWrappingKey(crypto.randomBytes(32), crypto.randomBytes(32));
  const wrapped = wrapVaultKey(kek, vaultKey);
  const wrongKek = prfWrappingKey(crypto.randomBytes(32), crypto.randomBytes(32));
  assert.throws(() => unwrapVaultKey(wrongKek, wrapped), passkeyError);
  const tampered = Buffer.from(wrapped);
  tampered[tampered.length - 1] ^= 1;
  assert.throws(() => unwrapVaultKey(kek, tampered), passkeyError);
  assert.throws(() => unwrapVaultKey(kek, wrapped.subarray(0, 40)), passkeyError);
  assert.throws(() => unwrapVaultKey(Buffer.alloc(16), wrapped), passkeyError);
  assert.throws(() => wrapVaultKey(Buffer.alloc(16), vaultKey), passkeyError);
  assert.throws(() => wrapVaultKey(kek, Buffer.alloc(16)), passkeyError);
  kek.fill(0);
  wrongKek.fill(0);
});

test("passkey state: a valid blob parses, every broken shape returns null", () => {
  const good = {
    v: 1,
    credentialId: "AbCdEfGhIjKlMnOpQrSt",
    rpId: "vault.example.test",
    prfSalt: crypto.randomBytes(32).toString("base64"),
    wrap: crypto.randomBytes(60).toString("base64"),
    counter: 3,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const parsed = parsePasskeyState(JSON.stringify(good));
  assert.ok(parsed);
  assert.equal(parsed.credentialId, good.credentialId);
  assert.equal(parsed.counter, 3);
  for (const bad of [
    { ...good, v: 2 },
    { ...good, credentialId: "short" },
    { ...good, rpId: "bad host!" },
    { ...good, prfSalt: "!!" },
    { ...good, wrap: "xx" },
    null,
    "not json",
    "{}",
    "[]",
  ]) {
    assert.equal(
      parsePasskeyState(typeof bad === "string" ? bad : JSON.stringify(bad)),
      null,
      JSON.stringify(bad),
    );
  }
  const minimal = parsePasskeyState(
    JSON.stringify({
      v: 1,
      credentialId: good.credentialId,
      rpId: good.rpId,
      prfSalt: good.prfSalt,
      wrap: good.wrap,
    }),
  );
  assert.ok(minimal);
  assert.equal("counter" in minimal, false);
});

test("the raw-key path opens the vault exactly like the passphrase path", () => {
  const obj = {
    cookies: [{ name: "a", domain: ".example.com", value: "1" }],
    origins: [],
    fingerprint: { navigator: { userAgent: "Firefox/1" }, screen: { width: 1, height: 2 } },
  };
  const blob = encryptVaultWithKey(obj, vaultKey, salt, "profile");
  const opened = decryptVaultWithRawKey(blob, vaultKey, "profile");
  assert.deepEqual(opened.obj, obj);
  assert.ok(opened.salt.equals(salt));
  assert.throws(() => decryptVaultWithRawKey(blob, crypto.randomBytes(32), "profile"));
  assert.throws(() => decryptVaultWithRawKey(blob.subarray(0, 20), vaultKey, "profile"));
});

test("the wrapping key is bound to the salt, so a rolled-back salt cannot unwrap", () => {
  const output = crypto.randomBytes(32);
  const firstSalt = crypto.randomBytes(32);
  const secondSalt = crypto.randomBytes(32);
  const wrapped = wrapVaultKey(prfWrappingKey(output, firstSalt), vaultKey);
  const firstKek = prfWrappingKey(output, firstSalt);
  const secondKek = prfWrappingKey(output, secondSalt);
  assert.throws(() => unwrapVaultKey(secondKek, wrapped), passkeyError);
  assert.ok(unwrapVaultKey(firstKek, wrapped).equals(vaultKey));
  firstKek.fill(0);
  secondKek.fill(0);
  vaultKey.fill(0);
  assert.equal(PASSKEY_FILE, "passkey.enc");
});
