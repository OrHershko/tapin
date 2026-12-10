import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  decryptTotpBlob,
  decryptVault,
  decryptVaultWithKey,
  decryptVaultWithRawKey,
  deriveKey,
  encryptTotpBlob,
  encryptVault,
  encryptVaultWithKey,
  rewriteTotpBlob,
  TOTP_GENERIC,
  VAULT_GENERIC,
} from "../../src/vault/crypto.mjs";

const PASS = "correct horse battery staple test!";
const OBJ = { cookies: [{ name: "a", value: "b" }], origins: [] };

const vaultError = { name: "VaultError", code: "VAULT_ERROR", message: VAULT_GENERIC };
const totpError = { name: "VaultError", code: "VAULT_ERROR", message: TOTP_GENERIC };

test("vault round-trip, wrong passphrase, tamper, truncation, magic", () => {
  const blob = encryptVault(OBJ, PASS);
  assert.equal(blob.subarray(0, 5).toString(), "RVLT1");
  assert.deepEqual(decryptVault(blob, PASS), OBJ);
  /** @type {(value: unknown, passphrase?: string) => void} */
  const bad = (value, passphrase = PASS) =>
    assert.throws(() => decryptVault(value, passphrase), vaultError);
  bad(blob, PASS + "x");
  bad(blob, "");
  for (const index of [0, 6, 21, 40, blob.length - 1]) {
    const tampered = Buffer.from(blob);
    tampered[index] ^= 1;
    bad(tampered);
  }
  bad(blob.subarray(0, blob.length - 1));
  bad(blob.subarray(0, 30));
  bad(Buffer.alloc(0));
  bad(Buffer.from("RVLT2" + "x".repeat(80)));
  bad("not a buffer");
  assert.notDeepEqual(encryptVault(OBJ, PASS), blob); // fresh salt/iv
});

test("siteTag: a vault of one site does not open as another; untagged layout still opens", () => {
  const tagged = encryptVault(OBJ, PASS, "alpha");
  assert.deepEqual(decryptVault(tagged, PASS, "alpha"), OBJ);
  /** @type {(fn: () => void) => void} */
  const bad = (fn) => assert.throws(fn, vaultError);
  bad(() => decryptVault(tagged, PASS, "beta"));
  bad(() => decryptVault(tagged, PASS));
  bad(() => decryptVault(encryptVault(OBJ, PASS), PASS, "alpha"));
  assert.deepEqual(decryptVault(encryptVault(OBJ, PASS), PASS), OBJ);
  // falsy tags behave like the legacy `String(siteTag || "")` AAD
  const nullTag = encryptVault(OBJ, PASS, /** @type {never} */ (null));
  assert.deepEqual(decryptVault(nullTag, PASS, /** @type {never} */ (null)), OBJ);
});

test("WithKey: same salt, fresh IV per write, and caller owns the returned key", () => {
  const blob = encryptVault(OBJ, PASS, "alpha");
  const opened = decryptVaultWithKey(blob, PASS, "alpha");
  assert.deepEqual(opened.obj, OBJ);
  assert.equal(opened.key.length, 32);
  assert.equal(opened.salt.length, 16);
  const first = encryptVaultWithKey(
    { cookies: [1], origins: [] },
    opened.key,
    opened.salt,
    "alpha",
  );
  const second = encryptVaultWithKey(
    { cookies: [1], origins: [] },
    opened.key,
    opened.salt,
    "alpha",
  );
  assert.ok(first.subarray(5, 21).equals(blob.subarray(5, 21))); // salt preserved
  assert.ok(!first.subarray(21, 33).equals(second.subarray(21, 33))); // fresh IV every write
  assert.deepEqual(decryptVault(first, PASS, "alpha"), { cookies: [1], origins: [] });
  assert.throws(() => decryptVault(first, PASS, "beta"), vaultError);
  assert.throws(() => decryptVaultWithKey(blob, PASS + "x", "alpha"), vaultError);
  opened.key.fill(0);
  assert.ok(opened.key.every((byte) => byte === 0));
});

test("RawKey: opens with the vault key, rejects a wrong key and preserves the salt", () => {
  const salt = crypto.randomBytes(16);
  const key = deriveKey(PASS, salt);
  const blob = encryptVaultWithKey(OBJ, key, salt, "profile");
  const opened = decryptVaultWithRawKey(blob, key, "profile");
  assert.deepEqual(opened.obj, OBJ);
  assert.ok(opened.salt.equals(salt));
  assert.throws(() => decryptVaultWithRawKey(blob, crypto.randomBytes(32), "profile"), vaultError);
  assert.throws(() => decryptVaultWithRawKey(blob.subarray(0, 20), key, "profile"), vaultError);
  assert.throws(() => decryptVaultWithRawKey(blob, Buffer.alloc(16), "profile"), vaultError);
  key.fill(0);
});

test("deriveKey: empty passphrase and bad salt are typed, generic failures", () => {
  const bad = { name: "VaultError", code: "VAULT_ERROR", message: VAULT_GENERIC };
  assert.throws(() => deriveKey("", crypto.randomBytes(16)), bad);
  assert.throws(() => deriveKey("x", Buffer.alloc(8)), bad);
  assert.throws(() => deriveKey("x", /** @type {never} */ ("salt")), bad);
  assert.throws(() => encryptVault(OBJ, ""), { name: "VaultError", code: "VAULT_ERROR" });
  assert.throws(() => encryptVaultWithKey(OBJ, Buffer.alloc(16), crypto.randomBytes(16)), {
    name: "VaultError",
    code: "VAULT_ERROR",
  });
  assert.throws(() => encryptVaultWithKey(OBJ, crypto.randomBytes(32), Buffer.alloc(8)), {
    name: "VaultError",
    code: "VAULT_ERROR",
  });
});

test("fingerprint payload survives the vault round trip", () => {
  const fingerprint = {
    navigator: {
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:135.0) Gecko/20100101 Firefox/135.0",
      hardwareConcurrency: 8,
    },
    screen: { width: 1920, height: 1080 },
  };
  const blob = encryptVault({ cookies: [], origins: [], fingerprint }, PASS, "alpha");
  const opened = decryptVault(blob, PASS, "alpha");
  assert.deepEqual(opened.fingerprint, fingerprint);
});

test("totp blob: round trip, layout, secret not in clear, caller-owned key", () => {
  const payload = { secret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", lastCounter: 12345 };
  const blob = encryptTotpBlob(payload, PASS);
  assert.equal(blob.subarray(0, 5).toString(), "RTOT1");
  assert.ok(blob.length > 5 + 16 + 12 + 16);
  assert.ok(!blob.includes(Buffer.from(payload.secret)));
  const opened = decryptTotpBlob(blob, PASS);
  assert.deepEqual(opened.obj, payload);
  assert.equal(opened.key.length, 32);
  assert.ok(opened.salt.equals(blob.subarray(5, 21)));
  opened.key.fill(0);
  assert.ok(opened.key.every((byte) => byte === 0));
  assert.ok(!encryptTotpBlob(payload, PASS).equals(blob)); // fresh salt + iv
});

test("totp blob: every failure is one generic error; formats never cross-open", () => {
  const payload = { secret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", lastCounter: 12345 };
  const blob = encryptTotpBlob(payload, PASS);
  /** @type {(value: unknown, passphrase?: string) => void} */
  const bad = (value, passphrase = PASS) =>
    assert.throws(() => decryptTotpBlob(value, passphrase), totpError);
  bad(blob, PASS + "x");
  bad(blob, "");
  bad(blob, /** @type {never} */ (null));
  for (const index of [0, 6, 21, 40, blob.length - 1]) {
    const tampered = Buffer.from(blob);
    tampered[index] ^= 1;
    bad(tampered);
  }
  bad(blob.subarray(0, blob.length - 1));
  bad(blob.subarray(0, 30));
  bad(Buffer.alloc(0));
  bad("not a buffer");
  const wrongMagic = Buffer.from(blob);
  wrongMagic.write("RTOT2", 0);
  bad(wrongMagic);
  bad(encryptVault(payload, PASS)); // RVLT1 never opens as a TOTP blob
  bad(Buffer.concat([Buffer.from("RTOT1"), encryptVault(payload, PASS).subarray(5)]));
  assert.throws(() => decryptVault(blob, PASS), vaultError);
  assert.throws(() => encryptTotpBlob(payload, ""), {
    name: "VaultError",
    code: "VAULT_ERROR",
    message: TOTP_GENERIC,
  });
});

test("rewriteTotpBlob: same salt + key, fresh IV every write", () => {
  const payload = { secret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", lastCounter: 12345 };
  const blob = encryptTotpBlob(payload, PASS);
  const opened = decryptTotpBlob(blob, PASS);
  const first = rewriteTotpBlob({ ...payload, lastCounter: 12346 }, opened.key, opened.salt);
  const second = rewriteTotpBlob({ ...payload, lastCounter: 12346 }, opened.key, opened.salt);
  assert.ok(first.subarray(5, 21).equals(blob.subarray(5, 21)));
  assert.ok(second.subarray(5, 21).equals(blob.subarray(5, 21)));
  const ivs = [blob, first, second].map((value) => value.subarray(21, 33).toString("hex"));
  assert.equal(new Set(ivs).size, 3);
  const reopened = decryptTotpBlob(first, PASS);
  assert.deepEqual(reopened.obj, { ...payload, lastCounter: 12346 });
  assert.ok(reopened.key.equals(opened.key));
  assert.throws(() => decryptTotpBlob(first, PASS + "x"), totpError);
  assert.throws(() => rewriteTotpBlob(payload, Buffer.alloc(16), opened.salt), {
    name: "VaultError",
    code: "VAULT_ERROR",
  });
  assert.throws(() => rewriteTotpBlob(payload, opened.key, Buffer.alloc(8)), {
    name: "VaultError",
    code: "VAULT_ERROR",
  });
  opened.key.fill(0);
  reopened.key.fill(0);
});
