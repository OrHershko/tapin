/**
 * Minimal, dependency-free JSON-RPC 2.0 codec for the MCP stdio transport
 * (newline-delimited JSON messages, no Content-Length framing).
 *
 * Invariants (PLAN §3, brief W2e):
 * - Parse errors answer -32700 (id null), non-request shapes -32600, unknown methods -32601,
 *   invalid params -32602 (thrown by handlers as RpcError), unexpected handler failures
 *   -32603. Notifications (no `id` member) are processed but NEVER answered.
 * - `negotiateProtocolVersion` picks the newest version we support that the client offered.
 * - `validateArgs` checks the subset of JSON Schema the tool schemas use; every violation is
 *   reported as a string so `tools/call` can answer -32602 with a data.errors list.
 */

/** MCP protocol versions this server supports, newest first. */
export const PROTOCOL_VERSIONS = Object.freeze(["2025-06-18", "2025-03-26", "2024-11-05"]);

/** Version replied when the client offers none we support. */
export const LATEST_PROTOCOL_VERSION = PROTOCOL_VERSIONS[0];

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

/** Longest accepted JSON-RPC id (string or numeric form); longer ids are -32600. */
export const MAX_ID_LENGTH = 256;

/**
 * A JSON-RPC error that handlers throw to answer with a specific code.
 */
export class RpcError extends Error {
  /**
   * @param {number} code
   * @param {string} message
   * @param {unknown} [data]
   */
  constructor(code, message, data) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.data = data;
  }
}

/**
 * @typedef {object} JsonRpcRequest
 * @property {"2.0"} jsonrpc
 * @property {string | number} id
 * @property {string} method
 * @property {unknown} [params]
 */

/**
 * @typedef {object} JsonRpcResponse
 * @property {"2.0"} jsonrpc
 * @property {string | number | null} id
 * @property {unknown} [result]
 * @property {{ code: number, message: string, data?: unknown }} [error]
 */

/**
 * @typedef {object} JsonSchema
 * @property {string} [type]
 * @property {Array<unknown>} [enum]
 * @property {number} [minLength]
 * @property {number} [maxLength]
 * @property {number} [minimum]
 * @property {number} [maximum]
 * @property {string[]} [required]
 * @property {Record<string, JsonSchema>} [properties]
 * @property {boolean} [additionalProperties]
 * @property {JsonSchema} [items]
 */

/**
 * Negotiate the protocol version: the newest version we support that the client offered
 * (clientVersion may be a single string or a list); otherwise our newest.
 *
 * @param {string | string[] | undefined} clientVersion
 * @returns {string}
 */
export function negotiateProtocolVersion(clientVersion) {
  const offered = Array.isArray(clientVersion) ? clientVersion : [clientVersion];
  const match = PROTOCOL_VERSIONS.find((v) => offered.includes(v));
  return match ?? LATEST_PROTOCOL_VERSION;
}

/**
 * @param {string | number | null} id
 * @param {number} code
 * @param {string} message
 * @param {unknown} [data]
 * @returns {JsonRpcResponse}
 */
function errorResponse(id, code, message, data) {
  /** @type {{ code: number, message: string, data?: unknown }} */
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id, error };
}

/**
 * @typedef {object} DispatcherOptions
 * @property {Record<string, (params: unknown) => unknown | Promise<unknown>>} requestHandlers
 * @property {Record<string, (params: unknown) => unknown | Promise<unknown>>} [notificationHandlers]
 * @property {import("../logger.mjs").Logger} [logger]
 */

/**
 * @param {string} line
 * @returns {{ ok: true, msg: unknown } | { ok: false, response: JsonRpcResponse }}
 */
function parseLine(line) {
  try {
    return { ok: true, msg: JSON.parse(line) };
  } catch {
    return { ok: false, response: errorResponse(null, PARSE_ERROR, "Parse error: not valid JSON") };
  }
}

/**
 * @param {unknown} id
 * @returns {boolean} True for a JSON-RPC id: a finite number or a string of at most 256 chars.
 */
export function isValidId(id) {
  if (typeof id === "number") return Number.isFinite(id) && String(id).length <= MAX_ID_LENGTH;
  return typeof id === "string" && id.length <= MAX_ID_LENGTH;
}

/**
 * @param {Record<string, unknown>} record
 * @returns {string | number | null} The id when it is a valid JSON-RPC id, else null.
 */
function idOf(record) {
  return isValidId(record.id) ? /** @type {string | number} */ (record.id) : null;
}

/**
 * @param {unknown} msg
 * @returns {JsonRpcResponse | null} An error response for a malformed message, else null.
 */
function invalidShape(msg) {
  if (typeof msg !== "object" || msg === null || Array.isArray(msg)) {
    return errorResponse(null, INVALID_REQUEST, "Invalid request: expected a JSON-RPC 2.0 object");
  }
  const record = /** @type {Record<string, unknown>} */ (msg);
  if (record.jsonrpc !== "2.0") {
    return errorResponse(idOf(record), INVALID_REQUEST, 'Invalid request: jsonrpc must be "2.0"');
  }
  if (typeof record.method !== "string") {
    return errorResponse(idOf(record), INVALID_REQUEST, "Invalid request: method must be a string");
  }
  if (Object.hasOwn(record, "id") && !isValidId(record.id)) {
    return errorResponse(
      null,
      INVALID_REQUEST,
      `Invalid request: id must be a string or number of at most ${MAX_ID_LENGTH} characters`,
    );
  }
  return null;
}

/**
 * Create a line dispatcher. One JSON-RPC message per line; results are returned (the caller
 * writes them to stdout), notifications produce null.
 *
 * @param {DispatcherOptions} options
 * @returns {(line: string) => Promise<JsonRpcResponse | null>}
 */
export function createDispatcher(options) {
  const { requestHandlers, notificationHandlers = {}, logger } = options;

  /**
   * @param {string} method
   * @param {unknown} params
   * @returns {Promise<void>}
   */
  async function runNotification(method, params) {
    const handler = Object.hasOwn(notificationHandlers, method)
      ? notificationHandlers[method]
      : undefined;
    if (!handler) return;
    try {
      await handler(params);
    } catch (err) {
      logger?.debug("notification handler failed", {
        method,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * @param {string | number} id
   * @param {string} method
   * @param {unknown} params
   * @returns {Promise<JsonRpcResponse>}
   */
  async function runRequest(id, method, params) {
    const handler = Object.hasOwn(requestHandlers, method) ? requestHandlers[method] : undefined;
    if (!handler) return errorResponse(id, METHOD_NOT_FOUND, `Method not found: ${method}`);
    try {
      const result = await handler(params);
      return { jsonrpc: "2.0", id, result: result === undefined ? null : result };
    } catch (err) {
      if (err instanceof RpcError) return errorResponse(id, err.code, err.message, err.data);
      logger?.debug("request handler failed unexpectedly", {
        method,
        reason: err instanceof Error ? err.message : String(err),
      });
      return errorResponse(id, INTERNAL_ERROR, "Internal error");
    }
  }

  return async function handleLine(line) {
    const parsed = parseLine(line);
    if (!parsed.ok) return parsed.response;
    const invalid = invalidShape(parsed.msg);
    if (invalid) return invalid;
    const record = /** @type {Record<string, unknown>} */ (parsed.msg);
    const method = /** @type {string} */ (record.method);
    if (!Object.hasOwn(record, "id")) {
      await runNotification(method, record.params);
      return null;
    }
    return runRequest(/** @type {string | number} */ (record.id), method, record.params);
  };
}

/**
 * @param {string} type
 * @param {unknown} value
 * @returns {boolean}
 */
function typeMatches(type, value) {
  switch (type) {
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && !Number.isNaN(value);
    case "integer":
      return Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return true;
  }
}

/**
 * @param {JsonSchema} schema
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} errors
 */
function collectErrors(schema, value, path, errors) {
  if (!schema || typeof schema !== "object") return;
  if (schema.type !== undefined && !typeMatches(schema.type, value)) {
    errors.push(`${path}: expected type ${schema.type}`);
    return;
  }
  if (schema.enum !== undefined && !schema.enum.some((e) => e === value)) {
    errors.push(`${path}: must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(", ")}`);
  }
  checkString(schema, value, path, errors);
  checkNumber(schema, value, path, errors);
  if (schema.type === "object") collectObjectErrors(schema, value, path, errors);
  const items = schema.items;
  if (schema.type === "array" && Array.isArray(value) && items) {
    value.forEach((item, i) => collectErrors(items, item, `${path}[${i}]`, errors));
  }
}

/**
 * @param {JsonSchema} schema
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} errors
 */
function checkString(schema, value, path, errors) {
  if (typeof value !== "string") return;
  if (schema.minLength !== undefined && value.length < schema.minLength) {
    errors.push(`${path}: must be at least ${schema.minLength} characters`);
  }
  if (schema.maxLength !== undefined && value.length > schema.maxLength) {
    errors.push(`${path}: must be at most ${schema.maxLength} characters`);
  }
}

/**
 * @param {JsonSchema} schema
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} errors
 */
function checkNumber(schema, value, path, errors) {
  if (typeof value !== "number") return;
  if (schema.minimum !== undefined && value < schema.minimum) {
    errors.push(`${path}: must be >= ${schema.minimum}`);
  }
  if (schema.maximum !== undefined && value > schema.maximum) {
    errors.push(`${path}: must be <= ${schema.maximum}`);
  }
}

/**
 * @param {JsonSchema} schema
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} errors
 */
function collectObjectErrors(schema, value, path, errors) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  const obj = /** @type {Record<string, unknown>} */ (value);
  for (const req of schema.required ?? []) {
    if (!Object.hasOwn(obj, req)) errors.push(`${path}: missing required property "${req}"`);
  }
  const props = schema.properties ?? {};
  for (const [key, entry] of Object.entries(obj)) {
    if (Object.hasOwn(props, key)) collectErrors(props[key], entry, `${path}.${key}`, errors);
    else if (schema.additionalProperties === false)
      errors.push(`${path}: unknown property "${key}"`);
  }
}

/**
 * Validate a value against the JSON Schema subset used by tool input schemas.
 *
 * @param {JsonSchema} schema
 * @param {unknown} value
 * @returns {string[]} Human-readable violations (empty when valid).
 */
export function validateArgs(schema, value) {
  /** @type {string[]} */
  const errors = [];
  collectErrors(schema, value, "$", errors);
  return errors;
}
