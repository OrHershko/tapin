/**
 * Structured, redacting logger for tapin.
 *
 * Invariants this module protects (PLAN §3, §4/I9):
 * - Library code never writes to the console; all output goes through an injected sink.
 * - Every record is one JSON object on one line.
 * - Values under keys that look secret (token, cookie, authorization, password, passphrase,
 *   secret, key, set-cookie, prf) and secret-looking text in strings are redacted recursively.
 * - The logger never throws for normal log calls and never mutates caller-provided objects.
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

/** @type {Readonly<Record<LogLevel, number>>} */
const LEVELS = Object.freeze({ error: 0, warn: 1, info: 2, debug: 3 });

/** Key names whose values are always redacted (PLAN §3). */
const SECRET_KEY = /token|cookie|authorization|password|passphrase|secret|key|set-cookie|prf/i;

/** One-use pairing keys in URLs, e.g. `https://host/pair?k=ab12`. */
const PAIR_KEY = /([?&]k=)[0-9a-fA-F]+/g;

/** Long hexadecimal blobs (pairing keys, digests, raw key material). */
const LONG_HEX = /\b[0-9a-fA-F]{32,}\b/g;

/** Long base64/base64url-looking blobs (secrets, wrapped keys, tokens). */
const LONG_BASE64 = /[A-Za-z0-9+/_-]{32,}={0,2}/g;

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
    .replace(LONG_BASE64, "[redacted]");
}

/**
 * Recursively copy a value, redacting secret keys and secret-looking strings.
 *
 * @param {unknown} value
 * @param {WeakSet<object>} [seen]
 * @returns {unknown}
 */
function redactValue(value, seen = new WeakSet()) {
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((item) => redactValue(item, seen));

  /** @type {LogFields} */
  const copy = {};
  for (const [key, entry] of Object.entries(value)) {
    copy[key] = SECRET_KEY.test(key) ? "[redacted]" : redactValue(entry, seen);
  }
  return copy;
}

/**
 * @param {LogFields | undefined} fields
 * @returns {LogFields}
 */
function redactFields(fields) {
  return /** @type {LogFields} */ (redactValue(fields ?? {}));
}

/**
 * Default sink: one line per record on stderr, never `console.*`.
 *
 * @param {string} line
 * @returns {void}
 */
function writeStderr(line) {
  process.stderr.write(`${line}\n`);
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

  /**
   * @param {LogLevel} entryLevel
   * @param {string} msg
   * @param {LogFields | undefined} fields
   * @returns {void}
   */
  const emit = (entryLevel, msg, fields) => {
    if (LEVELS[entryLevel] > threshold) return;
    const record = {
      ...redactFields(bindings),
      ...redactFields(fields),
      ts: new Date(now()).toISOString(),
      level: entryLevel,
      msg: redactText(String(msg)),
    };
    sink(JSON.stringify(record));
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
