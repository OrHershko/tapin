import assert from "node:assert/strict";
import test from "node:test";

import { createLogger } from "../../src/logger.mjs";
import {
  createDispatcher,
  INVALID_PARAMS,
  INTERNAL_ERROR,
  INVALID_REQUEST,
  METHOD_NOT_FOUND,
  negotiateProtocolVersion,
  PARSE_ERROR,
  RpcError,
  validateArgs,
} from "../../src/mcp/protocol.mjs";

const logger = createLogger({ level: "debug", sink: () => {} });

test("negotiateProtocolVersion picks the newest supported version the client offered", () => {
  assert.equal(negotiateProtocolVersion("2025-06-18"), "2025-06-18");
  assert.equal(negotiateProtocolVersion("2025-03-26"), "2025-03-26");
  assert.equal(negotiateProtocolVersion("2024-11-05"), "2024-11-05");
  assert.equal(negotiateProtocolVersion("2023-01-01"), "2025-06-18");
  assert.equal(negotiateProtocolVersion(["2024-11-05", "2025-03-26"]), "2025-03-26");
  assert.equal(negotiateProtocolVersion(undefined), "2025-06-18");
});

/**
 * @param {Record<string, unknown>} [extra]
 */
function dispatcher(extra = {}) {
  return createDispatcher({
    requestHandlers: {
      echo: (params) => ({ echoed: params }),
      boom: () => {
        throw new RpcError(INVALID_PARAMS, "bad params", { errors: ["$.x: required"] });
      },
      crash: () => {
        throw new Error("kaput");
      },
      nothing: () => undefined,
    },
    notificationHandlers: { "notifications/initialized": () => {} },
    logger,
    ...extra,
  });
}

test("request -> result, notification -> null, malformed input -> -32700", async () => {
  const handle = dispatcher();
  assert.deepEqual(
    await handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "echo", params: { a: 1 } })),
    {
      jsonrpc: "2.0",
      id: 1,
      result: { echoed: { a: 1 } },
    },
  );
  assert.equal(
    await handle(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })),
    null,
  );
  const parseErr = await handle("this is not json");
  assert.equal(parseErr?.error?.code, PARSE_ERROR);
  assert.equal(parseErr?.id, null);
});

test("shape errors -> -32600 with the request id when present", async () => {
  const handle = dispatcher();
  const batch = await handle(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "echo" }]));
  assert.equal(batch?.error?.code, INVALID_REQUEST);
  const badVersion = await handle(JSON.stringify({ jsonrpc: "1.0", id: 7, method: "echo" }));
  assert.equal(badVersion?.error?.code, INVALID_REQUEST);
  assert.equal(badVersion?.id, 7);
  const noMethod = await handle(JSON.stringify({ jsonrpc: "2.0", id: "x" }));
  assert.equal(noMethod?.error?.code, INVALID_REQUEST);
  assert.equal(noMethod?.id, "x");
});

test("unknown method -> -32601, handler RpcError -> its code+data, crash -> -32603, undefined -> null result", async () => {
  const handle = dispatcher();
  const unknown = await handle(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "nope" }));
  assert.equal(unknown?.error?.code, METHOD_NOT_FOUND);
  assert.equal(unknown?.error?.message, "Method not found: nope");
  const rpcErr = await handle(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "boom" }));
  assert.equal(rpcErr?.error?.code, INVALID_PARAMS);
  assert.deepEqual(rpcErr?.error?.data, { errors: ["$.x: required"] });
  const crash = await handle(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "crash" }));
  assert.equal(crash?.error?.code, INTERNAL_ERROR);
  const nothing = await handle(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "nothing" }));
  assert.deepEqual(nothing, { jsonrpc: "2.0", id: 5, result: null });
});

test("unknown notifications are ignored silently; failing notification handlers do not answer", async () => {
  let seen = 0;
  const handle = createDispatcher({
    requestHandlers: {},
    notificationHandlers: {
      "notifications/initialized": () => {
        seen += 1;
      },
      bad: () => {
        throw new Error("ignored");
      },
    },
    logger,
  });
  assert.equal(
    await handle(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })),
    null,
  );
  assert.equal(
    await handle(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled" })),
    null,
  );
  assert.equal(await handle(JSON.stringify({ jsonrpc: "2.0", method: "bad" })), null);
  assert.equal(seen, 1);
});

/**
 * @param {string[]} errors
 * @param {string} fragment
 * @returns {boolean}
 */
function has(errors, fragment) {
  return errors.some((e) => e.includes(fragment));
}

const TOOL_SCHEMA = {
  type: "object",
  properties: {
    url: { type: "string", minLength: 1, maxLength: 2048 },
    nth: { type: "integer", minimum: 0 },
    event: { type: "string", enum: ["unlocked", "done"] },
    tags: { type: "array", items: { type: "string" } },
    nested: {
      type: "object",
      properties: { a: { type: "number", maximum: 5 } },
      additionalProperties: false,
    },
  },
  required: ["url", "event"],
  additionalProperties: false,
};

test("prototype-named methods are unknown methods (-32601), never inherited handlers", async () => {
  const handle = dispatcher();
  for (const method of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
    const res = await handle(JSON.stringify({ jsonrpc: "2.0", id: method, method }));
    assert.equal(res?.error?.code, METHOD_NOT_FOUND, method);
    assert.equal(res?.result, undefined, `${method} must not answer a result`);
  }
});

test("additionalProperties:false rejects prototype-named own keys", () => {
  for (const key of ["__proto__", "constructor", "hasOwnProperty", "toString"]) {
    const args = JSON.parse(`{"url":"https://x.test","event":"done","${key}":1}`);
    const errors = validateArgs(TOOL_SCHEMA, args);
    assert.ok(has(errors, `unknown property "${key}"`), `${key}: ${errors.join(" | ")}`);
  }
  const absent = JSON.parse("{}");
  const missing = validateArgs(
    { type: "object", properties: { constructor: { type: "number" } }, required: ["constructor"] },
    absent,
  );
  assert.ok(has(missing, 'missing required property "constructor"'), missing.join(" | "));
});

test("ids must be a string or number of at most 256 characters (-32600)", async () => {
  const handle = dispatcher();
  const long = await handle(
    JSON.stringify({ jsonrpc: "2.0", id: "x".repeat(300), method: "echo" }),
  );
  assert.equal(long?.error?.code, INVALID_REQUEST);
  assert.equal(long?.id, null);
  const objectId = await handle(JSON.stringify({ jsonrpc: "2.0", id: { a: 1 }, method: "echo" }));
  assert.equal(objectId?.error?.code, INVALID_REQUEST);
  const arrayId = await handle(JSON.stringify({ jsonrpc: "2.0", id: [1], method: "echo" }));
  assert.equal(arrayId?.error?.code, INVALID_REQUEST);
  const boundary = await handle(
    JSON.stringify({ jsonrpc: "2.0", id: "y".repeat(256), method: "echo" }),
  );
  assert.equal(boundary?.error, undefined);
  assert.equal(boundary?.id, "y".repeat(256));
});

test("validateArgs accepts a valid document", () => {
  assert.deepEqual(validateArgs(TOOL_SCHEMA, { url: "https://x.test", event: "done" }), []);
  assert.deepEqual(validateArgs({ type: "string" }, "fine"), []);
});

test("validateArgs reports types, bounds, enums, required, additionalProperties, items", () => {
  const errors = validateArgs(TOOL_SCHEMA, {
    url: "",
    nth: -1,
    event: "nope",
    extra: 1,
    tags: ["ok", 3],
    nested: { a: 9, b: 1 },
  });
  assert.ok(has(errors, "$.url") && has(errors, "at least 1"));
  assert.ok(has(errors, "$.nth") && has(errors, ">= 0"));
  assert.ok(has(errors, "$.event") && has(errors, "unlocked"));
  assert.ok(has(errors, 'unknown property "extra"'));
  assert.ok(has(errors, "$.tags[1]") && has(errors, "string"));
  assert.ok(has(errors, "$.nested.a") && has(errors, "<= 5"));
  assert.ok(has(errors, '$.nested: unknown property "b"'));
});

test("validateArgs reports missing required properties and non-integer numbers", () => {
  const missing = validateArgs(TOOL_SCHEMA, {});
  assert.ok(has(missing, 'missing required property "url"'));
  assert.ok(has(missing, 'missing required property "event"'));
  assert.ok(has(validateArgs(TOOL_SCHEMA, { url: "x", event: "done", nth: 1.5 }), "integer"));
  assert.ok(has(validateArgs({ type: "number" }, "nope"), "expected type number"));
  const long = validateArgs(TOOL_SCHEMA, { url: "x".repeat(2049), event: "done" });
  assert.ok(has(long, "at most 2048"));
});
