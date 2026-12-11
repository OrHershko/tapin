import assert from "node:assert/strict";
import test from "node:test";

import { loadConfig } from "../src/config.mjs";
import { ConfigError } from "../src/errors.mjs";

/**
 * @param {string} value
 * @returns {import("../src/config.mjs").Config}
 */
function withRedirect(value) {
  return loadConfig({
    argv: [],
    env: { TAPIN_DONE_REDIRECT: value },
    platform: "linux",
    homedir: "/home/tester",
    cwd: "/work",
    readFile: () => {
      throw /** @type {NodeJS.ErrnoException} */ (
        Object.assign(new Error("missing"), { code: "ENOENT" })
      );
    },
  });
}

/**
 * @param {string} value
 * @param {string} part expected message part
 * @returns {ConfigError}
 */
function rejected(value, part) {
  /** @type {ConfigError | undefined} */
  let caught;
  assert.throws(
    () => withRedirect(value),
    (e) => {
      caught = e instanceof ConfigError ? e : undefined;
      return e instanceof ConfigError && e.message.includes(part);
    },
    JSON.stringify(value),
  );
  assert.ok(caught instanceof ConfigError);
  return caught;
}

const DENIED_SCHEMES = [
  "chrome",
  "chrome-extension",
  "edge",
  "brave",
  "about",
  "ftp",
  "ftps",
  "ws",
  "wss",
  "intent",
  "mailto",
  "tel",
  "sms",
  "data",
  "blob",
  "javascript",
  "vbscript",
  "file",
  "view-source",
  "moz-extension",
  "resource",
];

test("denied schemes are rejected, including mixed case", () => {
  for (const scheme of DENIED_SCHEMES) {
    rejected(`${scheme}://example.com/x`, "not allowed");
    const mixed = scheme
      .split("")
      .map((c, i) => (i % 2 === 0 ? c.toUpperCase() : c))
      .join("");
    rejected(`${mixed}://example.com/x`, "not allowed");
  }
});

test("userinfo is rejected and the message never echoes the value", () => {
  const secret = "PA55word-must-not-leak";
  for (const value of [
    `https://owner:${secret}@example.com/done`,
    `https://owner@example.com/done`,
    `myapp://:${secret}@done`,
  ]) {
    const err = rejected(value, "userinfo");
    assert.match(err.message, /doneRedirect/);
    assert.ok(!err.message.includes(secret), "message leaked the password");
    assert.ok(!err.message.includes("owner"), "message leaked the username");
    assert.ok(!err.message.includes(value), "message echoed the whole value");
    assert.ok(!err.toJSON().message.includes(secret));
  }
});

test("whitespace and control characters are rejected", () => {
  for (const value of [
    " javascript:alert(1)",
    " https://example.com/done",
    "https://example.com/done ",
    "https://example.com/a b",
    "https://example.com/\tx",
    "https://example.com/\nx",
    "https://example.com/\u0000x",
    "https://example.com/\u007fx",
  ]) {
    rejected(value, "whitespace or control characters");
  }
});

test("values longer than 2048 chars are rejected", () => {
  const prefix = "https://example.com/done?x=";
  const ok = prefix + "a".repeat(2048 - prefix.length);
  assert.equal(ok.length, 2048);
  assert.equal(withRedirect(ok).doneRedirect, ok);
  rejected(prefix + "a".repeat(2049 - prefix.length), "at most 2048");
});

test("unparseable values are rejected without echoing the value", () => {
  rejected("nourl", "valid URL");
  rejected("://", "valid URL");
});

test("custom app schemes and https URLs still work", () => {
  for (const value of [
    "myapp://done",
    "https://example.com/done",
    "https://example.com:8443/done?a=1",
  ]) {
    assert.equal(withRedirect(value).doneRedirect, value);
  }
});

test("IPv4-mapped, unspecified IPv6 and trailing-dot localhost spellings are rejected", () => {
  for (const value of [
    "https://[::ffff:127.0.0.1]/",
    "https://[::]/",
    "https://[::ffff:7f00:1]/",
    "https://localhost./",
    "https://foo.localhost./",
    "https://[::ffff:0.0.0.0]/",
    "https://[0:0:0:0:0:0:0:1]/",
    "https://[64:ff9b::127.0.0.1]/",
  ]) {
    rejected(value, "non-loopback");
  }
});

test("plain http, loopback and host-less targets stay rejected", () => {
  rejected("http://example.com/done", "not allowed");
  rejected("http://localhost:8080/done", "not allowed");
  rejected("https://localhost:9341/", "non-loopback");
  rejected("https://127.0.0.1/", "non-loopback");
  rejected("https://[::1]/", "non-loopback");
  rejected("https://app.localhost/", "non-loopback");
  rejected("myapp:done", "non-loopback");
});
