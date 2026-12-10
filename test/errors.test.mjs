import assert from "node:assert/strict";
import test from "node:test";

import {
  AuthError,
  ConfigError,
  GuardError,
  LockedError,
  TapinError,
  UsageError,
  VaultError,
  serializeError,
} from "../src/errors.mjs";

/**
 * @param {typeof TapinError} ErrorClass
 * @param {string} code
 * @returns {void}
 */
function assertSubclass(ErrorClass, code) {
  const err = new ErrorClass("boom");
  assert.ok(err instanceof TapinError);
  assert.ok(err instanceof Error);
  assert.equal(err.name, ErrorClass.name);
  assert.equal(err.code, code);
}

test("TapinError keeps code and cause", () => {
  const cause = new Error("inner");
  const err = new TapinError("outer", { code: "CUSTOM", cause });
  assert.equal(err.name, "TapinError");
  assert.equal(err.code, "CUSTOM");
  assert.equal(err.cause, cause);
});

test("TapinError defaults its code", () => {
  const err = new TapinError("plain");
  assert.equal(err.code, "TAPIN_ERROR");
  assert.equal(err.cause, undefined);
});

test("subclasses expose their stable codes", () => {
  assertSubclass(ConfigError, "CONFIG_ERROR");
  assertSubclass(AuthError, "AUTH_ERROR");
  assertSubclass(LockedError, "LOCKED");
  assertSubclass(GuardError, "GUARD_ERROR");
  assertSubclass(VaultError, "VAULT_ERROR");
  assertSubclass(UsageError, "USAGE_ERROR");
});

test("toJSON never exposes stack, cause or secrets", () => {
  const cause = new Error("internal cause");
  const longHex = "abcdef0123456789abcdef0123456789";
  const err = new AuthError(`bad ?k=deadbeef token ${longHex}`, { cause });

  const json = err.toJSON();
  assert.deepEqual(Object.keys(json).sort(), ["code", "message", "name"]);
  assert.equal(json.name, "AuthError");
  assert.equal(json.code, "AUTH_ERROR");
  assert.equal(json.message, "bad ?k=[redacted] token [redacted]");
  assert.equal("stack" in json, false);
  assert.equal("cause" in json, false);

  const serialized = JSON.stringify(err);
  assert.equal(serialized.includes("stack"), false);
  assert.equal(serialized.includes("internal cause"), false);
  assert.equal(serialized.includes(longHex), false);
  assert.equal(serialized.includes("deadbeef"), false);
});

test("serializeError exposes code and a redacted message", () => {
  const cause = new Error("inner");
  const err = new AuthError("bad ?k=deadbeef", { cause });

  assert.deepEqual(serializeError(err), {
    name: "AuthError",
    message: "bad ?k=[redacted]",
    code: "AUTH_ERROR",
    cause: { name: "Error", message: "inner" },
  });
  assert.equal("stack" in serializeError(err), false);
  assert.equal(typeof serializeError(err, { includeStack: true }).stack, "string");
});
