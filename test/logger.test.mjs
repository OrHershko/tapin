import assert from "node:assert/strict";
import test from "node:test";

import { createLogger } from "../src/logger.mjs";

/**
 * @typedef {object} Captured
 * @property {string[]} lines
 * @property {ReturnType<typeof createLogger>} logger
 */

/**
 * @param {import("../src/logger.mjs").LoggerOptions} [options]
 * @returns {Captured}
 */
function capture(options = {}) {
  /** @type {string[]} */
  const lines = [];
  const logger = createLogger({
    ...options,
    now: () => 0,
    sink: (line) => lines.push(line),
  });
  return { lines, logger };
}

test("emits one JSON object per line with injected time", () => {
  const { lines, logger } = capture();
  logger.info("hello", { n: 1 });
  assert.equal(lines.length, 1);
  const line = lines[0];
  assert.equal(typeof line, "string");
  assert.equal(line.includes("\n"), false);
  const record = JSON.parse(line);
  assert.deepEqual(record, {
    ts: new Date(0).toISOString(),
    level: "info",
    msg: "hello",
    n: 1,
  });
});

test("redacts secret keys recursively through objects and arrays", () => {
  const { lines, logger } = capture();
  const fields = {
    auth: { token: "t", nested: { password: "p" } },
    list: [{ cookie: "c" }, { value: "visible" }],
    headers: { authorization: "Bearer x", "set-cookie": "sid=1" },
    passphrase: "pp",
    secret: "s",
    prf: "f",
    apiKey: "k",
  };
  logger.info("redaction", fields);

  const record = JSON.parse(lines[0]);
  assert.equal(record.auth.token, "[redacted]");
  assert.equal(record.auth.nested.password, "[redacted]");
  assert.equal(record.list[0].cookie, "[redacted]");
  assert.equal(record.list[1].value, "visible");
  assert.equal(record.headers.authorization, "[redacted]");
  assert.equal(record.headers["set-cookie"], "[redacted]");
  assert.equal(record.passphrase, "[redacted]");
  assert.equal(record.secret, "[redacted]");
  assert.equal(record.prf, "[redacted]");
  assert.equal(record.apiKey, "[redacted]");

  // The caller's object is not mutated.
  assert.equal(fields.auth.token, "t");
  assert.equal(fields.headers.authorization, "Bearer x");
});

test("redacts pairing keys and long blobs in URLs and messages", () => {
  const { lines, logger } = capture();
  const longHex = "a".repeat(64);
  const longBase64 = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/";
  logger.info(`pair ?k=deadbeef id=${longHex} blob=${longBase64}`, {
    url: "https://example.test/callback?k=0123abcd&state=ok",
    nestedUrl: ["https://example.test/cb?k=fe12"],
  });

  const record = JSON.parse(lines[0]);
  assert.equal(record.msg, "pair ?k=[redacted] id=[redacted] blob=[redacted]");
  assert.equal(record.url, "https://example.test/callback?k=[redacted]&state=ok");
  assert.equal(record.nestedUrl[0], "https://example.test/cb?k=[redacted]");
  assert.equal(lines[0].includes(longHex), false);
  assert.equal(lines[0].includes(longBase64), false);
});

test("filters records below the configured level", () => {
  const { lines, logger } = capture({ level: "warn" });
  logger.debug("hidden");
  logger.info("hidden");
  logger.warn("shown warn");
  logger.error("shown error");
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).level, "warn");
  assert.equal(JSON.parse(lines[1]).level, "error");
});

test("child loggers inherit behaviour and merge bound fields", () => {
  const { lines, logger } = capture({ level: "debug" });
  const child = logger.child({ requestId: "r1", token: "bound-secret" }).child({ step: 2 });
  child.debug("child message");

  const record = JSON.parse(lines[0]);
  assert.equal(record.requestId, "r1");
  assert.equal(record.step, 2);
  assert.equal(record.token, "[redacted]");
  assert.equal(record.level, "debug");
  assert.equal(child.level, "debug");
});

test("rejects an unknown level", () => {
  assert.throws(
    () => createLogger({ level: /** @type {any} */ ("verbose") }),
    /Unknown log level: verbose/,
  );
  assert.throws(
    () => createLogger({ level: /** @type {any} */ ("toString") }),
    /Unknown log level: toString/,
  );
});
