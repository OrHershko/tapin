/**
 * Structured, redacting logger for tapin.
 *
 * Invariants this module protects (PLAN §3, §4/I9):
 * - Library code never writes to the console; all output goes through an injected sink.
 * - Every record is one JSON object on one line.
 * - Secret-shaped keys, and secret-looking text in strings, are redacted recursively.
 * - Errors serialize as `{ name, message, code?, stack?, cause? }`; a stack appears only at debug
 *   level, and `cause` is serialized one level deep. An error's own `toJSON` is never trusted.
 * - Logging never throws: throwing getters, BigInt, symbols, Map/Set, binary data, deep graphs,
 *   huge strings and failing `JSON.stringify` all degrade to safe markers instead of exceptions.
 * - The default stderr sink owns the stream's `error` handling: when the reader of our stderr
 *   pipe is gone (a SIGKILLed supervisor, PLAN §5.7) the first write fails with EPIPE, which
 *   would otherwise become an uncaughtException that logs to the same broken stream and spins
 *   the process forever; the stream is marked dead instead, so logging never throws.
 */

/** @typedef {"error" | "warn" | "info" | "debug"} LogLevel */
/** @typedef {(line: string) => void} LogSink */
/** @typedef {Record<string, unknown>} LogFields */

/**
 * @typedef {object} LoggerOptions
 * @property {LogLevel} [level] Minimum level that is emitted (default "info").
 * @property {LogSink} [sink] Receives each serialized single-line record (default: stderr).
 * @property {() => number} [now] Clock returning epoch milliseconds (default: Date.now).
 * @property {LogFields} [bindings] Fields bound to every record.
 */

/**
 * @typedef {object} Logger
 * @property {LogLevel} level Minimum level that is emitted.
 * @property {(msg: string, fields?: LogFields) => void} error
 * @property {(msg: string, fields?: LogFields) => void} warn
 * @property {(msg: string, fields?: LogFields) => void} info
 * @property {(msg: string, fields?: LogFields) => void} debug
 * @property {(bindings: LogFields) => Logger} child Create a logger with extra bound fields.
 */

/**
 * Safe, loggable shape of an error.
 *
 * @typedef {object} SerializedError
 * @property {string} name
 * @property {string} message
 * @property {string} [code]
 * @property {string} [stack]
 * @property {SerializedError} [cause]
 */

/**
 * @typedef {object} RedactContext
 * @property {WeakSet<object>} seen
 * @property {boolean} includeStack
 * @property {number} depth
 */

/** @type {Readonly<Record<LogLevel, number>>} */
const LEVELS = Object.freeze({ error: 0, warn: 1, info: 2, debug: 3 });

const MAX_DEPTH = 8;
const MAX_TEXT_LENGTH = 2000;
const NOT_SCALAR = Symbol("not-scalar");
const UNREADABLE = Symbol("unreadable");

// `key` is deliberately not a blanket substring: keyboard/keyName/hotkey are ordinary data (key
// presses are logged as `keyName`), while API/private/access key spellings stay secret.
const SECRET_KEY =
  /token|cookie|authorization|password|passphrase|secret|set-cookie|prf|credential|session|api[-_]?key|private[-_]?key|access[-_]?key|^key$/i;

const PAIR_KEY = /([?&]k=)[0-9a-fA-F]+/g;
const LONG_HEX = /\b[0-9a-fA-F]{32,}\b/g;
const JWT_LIKE = /[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g;

// `/` and `.` are excluded so ordinary paths and hostnames survive; shorter runs cannot match.
const BASE64_BLOB = /[A-Za-z0-9+_-]{40,}={0,2}/g;

/** Runs of 64+ chars are always key material; shorter runs must mix letters and digits.
 * @param {string} run @returns {string} */
function redactBlob(run) {
  if (run.length >= 64) return "[redacted]";
  if (/[0-9]/.test(run) && /[A-Za-z]/.test(run)) return "[redacted]";
  return run;
}

/**
 * Replace secret-looking substrings in free text.
 *
 * @param {string} text
 * @returns {string}
 */
export function redactText(text) {
  return text
    .replace(PAIR_KEY, "$1[redacted]")
    .replace(LONG_HEX, "[redacted]")
    .replace(JWT_LIKE, "[redacted]")
    .replace(BASE64_BLOB, redactBlob);
}

/** @param {string} text @returns {string} */
function sanitizeText(text) {
  if (text.length <= MAX_TEXT_LENGTH) return redactText(text);
  const redacted = redactText(text);
  const hidden = redacted.length - MAX_TEXT_LENGTH;
  if (hidden <= 0) return redacted;
  return `${redacted.slice(0, MAX_TEXT_LENGTH)}…[truncated ${hidden}]`;
}

/** @param {unknown} value @returns {string} */
function safeString(value) {
  try {
    return String(value);
  } catch {
    return "[unreadable]";
  }
}

/** Read a property (including getters) without letting a throwing accessor escape.
 * @param {object} target @param {string} key @returns {unknown} */
function safeGet(target, key) {
  try {
    return Reflect.get(target, key);
  } catch {
    return UNREADABLE;
  }
}

/** @param {object} target @param {string} key @param {string} fallback @returns {string} */
function readText(target, key, fallback) {
  const value = safeGet(target, key);
  return typeof value === "string" && value.length > 0 ? sanitizeText(value) : fallback;
}

/** Stacks follow `includeStack`; the cause of a cause is dropped so chains stay one level deep.
 * @param {unknown} err @param {boolean} includeStack @param {0 | 1} depth @returns {SerializedError} */
function serializeErrorValue(err, includeStack, depth) {
  if (!(err instanceof Error)) return { name: "Error", message: sanitizeText(safeString(err)) };

  /** @type {SerializedError} */
  const out = { name: readText(err, "name", "Error"), message: readText(err, "message", "") };
  const code = safeGet(err, "code");
  if (typeof code === "string" && code.length > 0) out.code = sanitizeText(code);

  if (includeStack) {
    const stack = safeGet(err, "stack");
    if (typeof stack === "string" && stack.length > 0) out.stack = sanitizeText(stack);
  }

  const cause = depth === 0 ? safeGet(err, "cause") : undefined;
  if (cause !== undefined && cause !== UNREADABLE) {
    out.cause =
      cause instanceof Error
        ? serializeErrorValue(cause, includeStack, 1)
        : { name: "Error", message: sanitizeText(safeString(cause)) };
  }
  return out;
}

/**
 * Public, reusable error serializer for logs and diagnostics.
 *
 * The result only contains `name`, `message`, an optional `code`, an optional `stack` when
 * `includeStack` is true, and an optional one-level `cause`. Message and stack text is redacted.
 * Any `toJSON` method on the error is ignored, so it cannot smuggle secrets into a record.
 *
 * @param {unknown} err
 * @param {{ includeStack?: boolean }} [options]
 * @returns {SerializedError}
 */
export function serializeError(err, options = {}) {
  return serializeErrorValue(err, options.includeStack === true, 0);
}

/** @param {unknown} value @returns {unknown} */
function redactScalar(value) {
  if (value === null || value === undefined) return value;
  switch (typeof value) {
    case "number":
    case "boolean":
      return value;
    case "bigint":
      return `${value}n`;
    case "symbol":
      return safeString(value);
    case "function":
      return "[function]";
    default:
      return NOT_SCALAR;
  }
}

/** @param {object} value @returns {string} */
function binaryMarker(value) {
  let length = 0;
  try {
    const view = /** @type {{ byteLength?: unknown }} */ (value);
    if (typeof view.byteLength === "number") length = view.byteLength;
  } catch {
    length = 0;
  }
  return `[binary ${length} bytes]`;
}

/** @param {Map<unknown, unknown>} value @param {RedactContext} ctx @returns {LogFields | string} */
function redactMap(value, ctx) {
  /** @type {LogFields} */
  const out = {};
  try {
    for (const [key, entry] of value) {
      const name = typeof key === "string" ? key : safeString(key);
      out[name] = SECRET_KEY.test(name)
        ? "[redacted]"
        : redactValue(entry, { ...ctx, depth: ctx.depth + 1 });
    }
  } catch {
    return "[unreadable]";
  }
  return out;
}

/** Sets and arrays both serialize as arrays of redacted entries.
 * @param {Set<unknown> | unknown[]} value @param {RedactContext} ctx @returns {unknown[] | string} */
function redactSequence(value, ctx) {
  try {
    return Array.from(value, (entry) => redactValue(entry, { ...ctx, depth: ctx.depth + 1 }));
  } catch {
    return "[unreadable]";
  }
}

/** @param {object} value @param {string} key @param {RedactContext} ctx @returns {unknown} */
function redactField(value, key, ctx) {
  if (SECRET_KEY.test(key)) return "[redacted]";
  const entry = safeGet(value, key);
  if (entry === UNREADABLE) return "[unreadable]";
  return redactValue(entry, { ...ctx, depth: ctx.depth + 1 });
}

/** @param {object} value @param {RedactContext} ctx @returns {LogFields | string} */
function redactPlainObject(value, ctx) {
  let keys;
  try {
    keys = Object.keys(value);
  } catch {
    return "[unreadable]";
  }
  /** @type {LogFields} */
  const copy = {};
  for (const key of keys) copy[key] = redactField(value, key, ctx);
  return copy;
}

/** @param {object} value @param {RedactContext} ctx @returns {unknown} */
function redactObject(value, ctx) {
  if (value instanceof Error) return serializeErrorValue(value, ctx.includeStack, 0);
  if (value instanceof Map) return redactMap(value, ctx);
  if (value instanceof Set || Array.isArray(value)) return redactSequence(value, ctx);
  return redactPlainObject(value, ctx);
}

/** @param {unknown} value @param {RedactContext} ctx @returns {unknown} */
function redactValue(value, ctx) {
  if (typeof value === "string") return sanitizeText(value);

  const scalar = redactScalar(value);
  if (scalar !== NOT_SCALAR) return scalar;

  const object = /** @type {object} */ (value);
  if (ctx.depth > MAX_DEPTH) return "[max-depth]";
  if (ArrayBuffer.isView(object) || object instanceof ArrayBuffer) return binaryMarker(object);
  if (object instanceof Date) {
    try {
      return object.toISOString();
    } catch {
      return "[invalid date]";
    }
  }
  if (ctx.seen.has(object)) return "[circular]";
  ctx.seen.add(object);
  return redactObject(object, ctx);
}

/** @param {LogFields | undefined} fields @param {boolean} includeStack @returns {LogFields} */
function redactFields(fields, includeStack) {
  const ctx = { seen: new WeakSet(), includeStack, depth: 0 };
  return /** @type {LogFields} */ (redactValue(fields ?? {}, ctx));
}

/** @param {() => number} now @returns {string} */
function timestamp(now) {
  try {
    return new Date(now()).toISOString();
  } catch {
    return new Date(0).toISOString();
  }
}

/** Last-resort line when even `JSON.stringify` cannot handle the redacted record.
 * @param {LogLevel} level @returns {string} */
function fallbackLine(level) {
  return `{"level":"${level}","msg":"[unserializable log record]"}`;
}

/**
 * True once stderr has failed (EPIPE when the supervisor died, or any other write error): the
 * default sink below becomes a no-op instead of throwing.
 */
let stderrDead = false;

// This module owns the default stderr sink, so it owns the stream's error event; EPIPE is the
// expected case and any error marks the stream dead. The handler never rethrows.
process.stderr.on("error", () => {
  stderrDead = true;
});

/**
 * Default sink: one line per record on stderr, never `console.*`; a dead stream is skipped.
 * @param {string} line
 * @returns {void}
 */
function writeStderr(line) {
  if (stderrDead || process.stderr.destroyed) return;
  try {
    process.stderr.write(`${line}\n`, (error) => {
      if (error) stderrDead = true;
    });
  } catch {
    stderrDead = true;
  }
}

/**
 * Build the logger closure. Kept separate from `createLogger` so child creation shares the
 * exact same level, sink and clock.
 *
 * @param {LogLevel} level
 * @param {LogSink} sink
 * @param {() => number} now
 * @param {LogFields} bindings
 * @returns {Logger}
 */
function makeLogger(level, sink, now, bindings) {
  const threshold = LEVELS[level];
  const includeStack = level === "debug";

  /**
   * @param {LogLevel} entryLevel
   * @param {string} msg
   * @param {LogFields | undefined} fields
   * @returns {void}
   */
  const emit = (entryLevel, msg, fields) => {
    if (LEVELS[entryLevel] > threshold) return;
    let line;
    try {
      const record = {
        ...redactFields(bindings, includeStack),
        ...redactFields(fields, includeStack),
        ts: timestamp(now),
        level: entryLevel,
        msg: sanitizeText(String(msg)),
      };
      line = JSON.stringify(record) ?? fallbackLine(entryLevel);
    } catch {
      // Redaction normally keeps stringify safe, but a hostile value must never break a log call.
      line = fallbackLine(entryLevel);
    }
    sink(line);
  };

  return {
    level,
    error: (msg, fields) => emit("error", msg, fields),
    warn: (msg, fields) => emit("warn", msg, fields),
    info: (msg, fields) => emit("info", msg, fields),
    debug: (msg, fields) => emit("debug", msg, fields),
    child: (extra) => makeLogger(level, sink, now, { ...bindings, ...extra }),
  };
}

/**
 * Create a structured logger.
 *
 * @param {LoggerOptions} [options]
 * @returns {Logger}
 * @throws {TypeError} When `level` is not one of error|warn|info|debug.
 */
export function createLogger(options = {}) {
  const level = options.level ?? "info";
  if (!Object.hasOwn(LEVELS, level)) throw new TypeError(`Unknown log level: ${String(level)}`);
  return makeLogger(
    level,
    options.sink ?? writeStderr,
    options.now ?? Date.now,
    options.bindings ?? {},
  );
}
