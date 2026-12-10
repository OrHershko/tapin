import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deriveKey } from "../../src/vault/crypto.mjs";
import {
  assertNotLockedOut,
  clearFailures,
  isLockedOut,
  LOCKOUT_FILE,
  lockoutState,
  recordFailure,
} from "../../src/vault/lockout.mjs";
import {
  PASSKEY_GENERIC,
  prfWrappingKey,
  unwrapVaultKey,
  wrapVaultKey,
} from "../../src/vault/passkey.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "tapin-vault-lock-"));
/** @param {string} dir */
const rm = (dir) => fs.rmSync(dir, { recursive: true, force: true });

test("lockout progression, persistence and exponential back-off", () => {
  const dir = tmp();
  try {
    const t = 1_000_000;
    assert.deepEqual(lockoutState(dir), { fails: 0, until: 0, lockouts: 0 });
    assert.equal(isLockedOut(dir, t), 0);
    assert.equal(recordFailure(dir, t).locked, false);
    assert.equal(recordFailure(dir, t).locked, false);
    assert.equal(isLockedOut(dir, t), 0);
    assert.equal(recordFailure(dir, t).locked, true);
    assert.equal(isLockedOut(dir, t), 15 * 60 * 1000);
    assert.equal(lockoutState(dir).lockouts, 1); // a fresh process sees the persisted level
    assert.equal(isLockedOut(dir, t + 15 * 60 * 1000), 0); // expiry is time-based
    const t2 = t + 20 * 60 * 1000;
    recordFailure(dir, t2);
    recordFailure(dir, t2);
    assert.equal(recordFailure(dir, t2).locked, true);
    assert.equal(isLockedOut(dir, t2), 30 * 60 * 1000); // second lockout doubles
    for (let round = 0; round < 40; round += 1) recordFailure(dir, t2);
    assert.ok(isLockedOut(dir, t2) <= 24 * 3600 * 1000); // cap
    const level = lockoutState(dir).lockouts;
    clearFailures(dir);
    assert.equal(isLockedOut(dir, t2), 0);
    assert.equal(lockoutState(dir).lockouts, level); // level survives a success
    assert.ok(level >= 2);
    recordFailure(dir, t2);
    recordFailure(dir, t2);
    assert.equal(recordFailure(dir, t2).locked, true);
    assert.equal(lockoutState(dir).lockouts, level + 1);
  } finally {
    rm(dir);
  }
});

test("lockout file keeps the legacy compact format and has no .bak", () => {
  const dir = tmp();
  try {
    recordFailure(dir, 42);
    recordFailure(dir, 42);
    const raw = fs.readFileSync(path.join(dir, LOCKOUT_FILE), "utf8");
    assert.equal(raw, '{"fails":2,"until":0,"lockouts":0}');
    assert.equal(fs.existsSync(path.join(dir, `${LOCKOUT_FILE}.bak`)), false);
  } finally {
    rm(dir);
  }
});

test("corrupt or unreadable lockout state fails closed and is left alone", () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, LOCKOUT_FILE), "{garbage", { mode: 0o600 });
    assert.equal(lockoutState(dir).until, Number.MAX_SAFE_INTEGER);
    assert.ok(isLockedOut(dir, 1_000_000) > 0);
    const result = recordFailure(dir, 1_000_000);
    assert.deepEqual(result, { locked: true, until: Number.MAX_SAFE_INTEGER });
    assert.equal(fs.readFileSync(path.join(dir, LOCKOUT_FILE), "utf8"), "{garbage");
    assert.doesNotThrow(() => clearFailures(dir));
    assert.equal(fs.readFileSync(path.join(dir, LOCKOUT_FILE), "utf8"), "{garbage");
    assert.throws(() => assertNotLockedOut(dir, 1_000_000), {
      name: "LockedError",
      code: "LOCKED",
    });
  } finally {
    rm(dir);
  }
});

test("assertNotLockedOut throws only while the injected clock is inside the window", () => {
  const dir = tmp();
  try {
    const t = 7_000_000;
    recordFailure(dir, t);
    recordFailure(dir, t);
    recordFailure(dir, t);
    assert.throws(() => assertNotLockedOut(dir, t), { name: "LockedError", code: "LOCKED" });
    assert.doesNotThrow(() => assertNotLockedOut(dir, t + 15 * 60 * 1000));
  } finally {
    rm(dir);
  }
});

test("a wrong passkey PRF is exactly one lockout failure with the generic error", () => {
  const dir = tmp();
  try {
    const key = deriveKey("correct horse battery staple test!", crypto.randomBytes(16));
    const prfSalt = crypto.randomBytes(32);
    const prf = crypto.randomBytes(32);
    const wrapped = wrapVaultKey(prfWrappingKey(prf, prfSalt), key);
    const now = 9_000_000;
    /** @param {Buffer} output */
    const attempt = (output) => {
      let kek = null;
      try {
        kek = prfWrappingKey(output, prfSalt);
        const unwrapped = unwrapVaultKey(kek, wrapped);
        unwrapped.fill(0);
        clearFailures(dir);
        return true;
      } catch (err) {
        recordFailure(dir, now);
        throw err;
      } finally {
        if (kek) kek.fill(0);
      }
    };
    assert.throws(() => attempt(crypto.randomBytes(32)), {
      name: "AuthError",
      code: "AUTH_ERROR",
      message: PASSKEY_GENERIC,
    });
    assert.equal(lockoutState(dir).fails, 1);
    assert.throws(() => attempt(crypto.randomBytes(32)), { message: PASSKEY_GENERIC });
    assert.equal(lockoutState(dir).fails, 2);
    assert.throws(() => attempt(crypto.randomBytes(32)), { message: PASSKEY_GENERIC });
    assert.equal(lockoutState(dir).fails, 0);
    assert.equal(lockoutState(dir).lockouts, 1);
    assert.equal(isLockedOut(dir, now), 15 * 60 * 1000);
    assert.equal(attempt(prf), true); // the correct PRF still unwraps the same blob
    assert.equal(lockoutState(dir).fails, 0);
    key.fill(0);
  } finally {
    rm(dir);
  }
});
