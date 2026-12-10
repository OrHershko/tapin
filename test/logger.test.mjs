import assert from "node:assert/strict";
import test from "node:test";

import { createLogger, serializeError } from "../src/logger.mjs";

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

/**
 * Log one message and return the parsed record.
 *
 * @param {string} msg
 * @param {import("../src/logger.mjs").LogFields} [fields]
 * @param {import("../src/logger.mjs").LoggerOptions} [options]
 * @returns {Record<string, any>}
 */
function logOne(msg, fields, options) {
  const { lines, logger } = capture(options);
  logger.info(msg, fields);
  assert.equal(lines.length, 1);
  return JSON.parse(lines[0]);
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

test("keeps key-shaped names secret but lets keyName/hotkey/keyboard/monkey through", () => {
  const record = logOne("keys", {
    token: "x",
    cookie: "x",
    authorization: "x",
    password: "x",
    passphrase: "x",
    secret: "x",
    "set-cookie": "x",
    prf: "x",
    credential: "x",
    session: "x",
    apiKey: "x",
    api_key: "x",
    "api-key": "x",
    privateKey: "x",
    access_key: "x",
    key: "x",
    keyboard: "visible",
    monkey: "visible",
    keyName: "ArrowUp",
    hotkey: "Ctrl+K",
  });

  for (const key of [
    "token",
    "cookie",
    "authorization",
    "password",
    "passphrase",
    "secret",
    "set-cookie",
    "prf",
    "credential",
    "session",
    "apiKey",
    "api_key",
    "api-key",
    "privateKey",
    "access_key",
    "key",
  ]) {
    assert.equal(record[key], "[redacted]", `expected ${key} to be redacted`);
  }
  assert.equal(record.keyboard, "visible");
  assert.equal(record.monkey, "visible");
  assert.equal(record.keyName, "ArrowUp");
  assert.equal(record.hotkey, "Ctrl+K");
});

test("redacts pairing keys and long blobs in URLs and messages", () => {
  const { lines, logger } = capture();
  const longHex = "a".repeat(64);
  const longBase64 = "AbCdEf0123456789".repeat(3);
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

/** @type {ReadonlyArray<readonly [string, string]>} */
const MUST_REDACT = [
  ["pairing key URL", "https://example.test/pair?k=deadbeef"],
  ["43-char base64url token", "Abc123XYZ".repeat(5).slice(0, 43)],
  ["64-char hex digest", "0123456789abcdef".repeat(4)],
  [
    "JWT-like token",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
  ],
  [
    "JWT-like token ending in a dash",
    `${"Abc123".repeat(4)}.${"Def456".repeat(4)}.${"Ghi789".repeat(4)}-`,
  ],
];

for (const [label, secret] of MUST_REDACT) {
  test(`redacts ${label}`, () => {
    const record = logOne(`value ${secret}`);
    assert.equal(record.msg.includes(secret), false);
    assert.match(record.msg, /\[redacted\]/);
  });
}

/** @type {ReadonlyArray<readonly [string, string]>} */
const MUST_SURVIVE = [
  ["long unix path", "/home/user/project/src/gate/server.mjs"],
  ["windows path", "C:\\Users\\example\\project\\src\\gate\\server.mjs"],
  ["URL with a long path", "https://example.test/some/very/long/path/that/keeps/going/resource.js"],
  [
    "long English sentence",
    "The quick brown fox jumps over the lazy dog while the application keeps serving requests.",
  ],
  ["sha-like short hex", "abcdef012345"],
];

for (const [label, text] of MUST_SURVIVE) {
  test(`keeps ${label}`, () => {
    const record = logOne(text);
    assert.equal(record.msg, text);
  });
}

test("serializes Error values without stack at info level", () => {
  const record = logOne("x", { err: new Error("boom secret=abc") });
  assert.deepEqual(record.err, { name: "Error", message: "boom secret=abc" });
});

test("includes a redacted stack only when the logger level is debug", () => {
  const secret = "a".repeat(64);
  const info = logOne("x", { err: new Error(`boom ${secret}`) });
  assert.equal("stack" in info.err, false);

  const debug = logOne("x", { err: new Error(`boom ${secret}`) }, { level: "debug" });
  assert.equal(typeof debug.err.stack, "string");
  assert.match(debug.err.stack, /^Error: boom/);
  assert.equal(debug.err.stack.includes(secret), false);
});

test("serializes TapinError code and serializes cause one level deep", () => {
  const root = new Error("root");
  const mid = new Error("mid", { cause: root });
  const top = new Error("top", { cause: mid });
  const record = logOne("x", { err: top });

  assert.deepEqual(record.err, {
    name: "Error",
    message: "top",
    cause: { name: "Error", message: "mid" },
  });
});

test("never uses toJSON fields that could carry secrets", () => {
  const err = new Error("real message");
  const tagged = /** @type {Error & { toJSON: () => unknown }} */ (err);
  tagged.toJSON = () => ({ name: "Fake", message: "fake", token: "leaked-secret-value" });

  const record = logOne("x", { err });
  assert.deepEqual(record.err, { name: "Error", message: "real message" });
  assert.equal(JSON.stringify(record).includes("leaked-secret-value"), false);
});

test("does not throw on getters that throw", () => {
  const trap = {};
  Object.defineProperty(trap, "safe", { enumerable: true, get: () => "ok" });
  Object.defineProperty(trap, "danger", {
    enumerable: true,
    get: () => {
      throw new Error("getter boom");
    },
  });

  const record = logOne("x", { trap });
  assert.equal(record.trap.safe, "ok");
  assert.equal(record.trap.danger, "[unreadable]");
});

test("does not throw on BigInt or symbols", () => {
  const record = logOne("x", { big: 10n, sym: Symbol("unit") });
  assert.equal(record.big, "10n");
  assert.equal(record.sym, "Symbol(unit)");
});

test("serializes Map and Set entries safely", () => {
  const record = logOne("x", {
    map: new Map([
      ["visible", "1"],
      ["token", "map-secret"],
    ]),
    set: new Set([1, "two"]),
  });

  assert.deepEqual(record.map, { visible: "1", token: "[redacted]" });
  assert.deepEqual(record.set, [1, "two"]);
  assert.equal(JSON.stringify(record).includes("map-secret"), false);
});

test("serializes Buffer and TypedArray as a binary size marker", () => {
  const record = logOne("x", {
    buf: Buffer.from("super secret bytes"),
    typed: new Uint8Array([1, 2, 3]),
  });

  assert.equal(record.buf, "[binary 18 bytes]");
  assert.equal(record.typed, "[binary 3 bytes]");
  assert.equal(JSON.stringify(record).includes("super secret bytes"), false);
});

test("stops at the maximum depth", () => {
  /** @typedef {{ next?: DepthNode }} DepthNode */
  /** @type {DepthNode} */
  const root = {};
  let cursor = root;
  for (let i = 0; i < 10; i += 1) {
    /** @type {DepthNode} */
    const next = {};
    cursor.next = next;
    cursor = next;
  }

  const record = logOne("x", { root });
  let node = record.root;
  for (let i = 0; i < 20 && typeof node === "object" && node !== null; i += 1) {
    node = node.next;
  }
  assert.equal(node, "[max-depth]");
});

test("truncates very long strings at 2000 characters", () => {
  const long = "word ".repeat(500);
  const record = logOne("x", { long });
  assert.equal(record.long, `${long.slice(0, 2000)}…[truncated 500]`);
});

test("never throws on an object whose toJSON throws", () => {
  const weird = {
    visible: "ok",
    toJSON() {
      throw new Error("toJSON boom");
    },
  };
  const record = logOne("x", { weird });
  assert.equal(record.weird.visible, "ok");
  assert.equal(JSON.stringify(record).includes("toJSON boom"), false);
});

test("falls back to a minimal safe record when JSON.stringify fails", () => {
  const { lines, logger } = capture();
  const original = /** @type {{ stringify: (value: unknown) => string }} */ (JSON).stringify;
  Reflect.set(JSON, "stringify", () => {
    throw new Error("stringify boom");
  });
  try {
    logger.info("x", { a: 1 });
  } finally {
    Reflect.set(JSON, "stringify", original);
  }

  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), {
    level: "info",
    msg: "[unserializable log record]",
  });
});

test("serializeError includes stack only when asked", () => {
  const err = new Error("boom");
  const plain = serializeError(err, { includeStack: false });
  assert.deepEqual(plain, { name: "Error", message: "boom" });
  assert.equal("stack" in plain, false);

  const withStack = serializeError(err, { includeStack: true });
  assert.equal(typeof withStack.stack, "string");
  assert.match(String(withStack.stack), /^Error: boom/);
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
