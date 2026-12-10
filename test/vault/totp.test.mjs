import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  base32Decode,
  base32Encode,
  genSecretBase32,
  otpauthUri,
  totp,
  verifyTotp,
} from "../../src/vault/totp.mjs";

const SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"; // RFC 6238 SHA-1 secret "12345678901234567890"

test("base32 of the RFC secret", () => {
  assert.equal(base32Encode(Buffer.from("12345678901234567890")), SECRET);
  assert.equal(base32Decode(SECRET).toString(), "12345678901234567890");
  assert.equal(base32Decode(SECRET.toLowerCase()).toString(), "12345678901234567890");
  assert.equal(
    base32Decode("GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ=====").toString(),
    "12345678901234567890",
  );
});

test("base32Decode rejects empty and non-base32 text with a typed error", () => {
  for (const value of ["", "!!!!", "0189", "AB CD!"]) {
    assert.throws(() => base32Decode(value), { name: "VaultError", code: "VAULT_ERROR" });
  }
});

test("RFC 6238 SHA1 vectors", () => {
  assert.equal(totp(SECRET, 59000, 30, 8), "94287082");
  assert.equal(totp(SECRET, 59000), "287082");
  assert.equal(totp(SECRET, 1111111109000, 30, 8), "07081804");
  assert.equal(totp(SECRET, 1234567890000, 30, 8), "89005924");
});

test("verifyTotp: window, replay, format", () => {
  const t = 59000; // counter 1
  assert.deepEqual(verifyTotp(SECRET, "287082", t, -1), { ok: true, counter: 1 });
  assert.deepEqual(verifyTotp(SECRET, "287082", t, 1), { ok: false, counter: null }); // replay
  assert.deepEqual(verifyTotp(SECRET, "287082", t, 0), { ok: true, counter: 1 });
  assert.deepEqual(verifyTotp(SECRET, "287082", t + 30000, -1), { ok: true, counter: 1 }); // one step late
  assert.deepEqual(verifyTotp(SECRET, "287082", t - 30000 + 1000, -1), { ok: true, counter: 1 });
  assert.deepEqual(verifyTotp(SECRET, "287082", t + 60000, -1), { ok: false, counter: null });
  assert.equal(verifyTotp(SECRET, "28708", t, -1).ok, false);
  assert.equal(verifyTotp(SECRET, "2870821", t, -1).ok, false);
  assert.equal(verifyTotp(SECRET, 287082, t, -1).ok, false);
  assert.equal(verifyTotp(SECRET, "000000", t, -1).ok, false);
  assert.equal(verifyTotp("not base32!!", "287082", t, -1).ok, false);
});

test("replay guard: a persisted counter rejects the same code on the next attempt", () => {
  const t = 1234567890000;
  const code = totp(SECRET, t);
  const first = verifyTotp(SECRET, code, t, -1);
  assert.equal(first.ok, true);
  assert.notEqual(first.counter, null);
  assert.deepEqual(verifyTotp(SECRET, code, t + 5000, first.counter ?? -1), {
    ok: false,
    counter: null,
  });
  const next = verifyTotp(SECRET, totp(SECRET, t + 30000), t + 30000, first.counter ?? -1);
  assert.equal(next.ok, true);
});

test("secret + otpauth uri", () => {
  const secret = genSecretBase32();
  assert.match(secret, /^[A-Z2-7]{32}$/);
  assert.equal(verifyTotp(secret, totp(secret, 1234567890000), 1234567890000, -1).ok, true);
  const uri = otpauthUri(secret, "a b", "Example");
  assert.match(uri, /^otpauth:\/\/totp\/Example:a%20b\?secret=[A-Z2-7]{32}&issuer=Example/);
  assert.match(uri, /algorithm=SHA1&digits=6&period=30$/);
});

test("genSecretBase32 uses injected randomness", () => {
  const value = genSecretBase32(() => Buffer.alloc(20, 0xff));
  assert.equal(value, base32Encode(Buffer.alloc(20, 0xff)));
  assert.equal(value.length, 32);
  const random = genSecretBase32(crypto.randomBytes);
  assert.match(random, /^[A-Z2-7]{32}$/);
});
