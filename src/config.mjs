/**
 * Configuration loader for tapin (PLAN §5.1, §5.4). Invariants: precedence is always defaults <
 * config file < TAPIN_* env < CLI flags; unknown keys anywhere throw ConfigError with the exact
 * path; config files never hold secrets; types are strictly validated (integer ports 1..65535,
 * minutes 1..1440, enums, locale regex, doneRedirect scheme/loopback rules, bare-hostname ui.hosts,
 * env booleans only 1|true|0|false); relative home/sitesDir from a FILE resolve against the file's
 * dir, never cwd; the result is deep-frozen and inputs are never mutated.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ConfigError } from "./errors.mjs";

/**
 * Resolved, deep-frozen configuration (PLAN §5.1). home/sitesDir are absolute; doneRedirect is
 * null, an https: URL or a custom app-scheme URL; ui.hosts are bare hostnames; ports are 1..65535.
 */
/** @typedef {{ home: string, engine: "camoufox" | "chromium", locale: string, sitesDir: string, doneRedirect: string | null, ui: { port: number, hosts: string[], pairWindowMin: number, maxPairings: number, pairFragment: string | null }, gate: { port: number }, remote: { mode: "none" | "tailscale-serve", servePort: number }, unlockMin: number, idleMin: number, ttlMin: number, agent: { input: boolean, unsafeCredentialAccess: boolean } }} Config */
/** @typedef {{ argv?: string[], env?: NodeJS.ProcessEnv, platform?: string, homedir?: string, readFile?: (file: string) => string | Buffer, cwd?: string }} LoadConfigOptions */
/** @typedef {{ config?: string, engine?: "camoufox" | "chromium", site?: string[], locale?: string, home?: string, uiPort?: number, gatePort?: number, remote?: "none" | "tailscale-serve", unsafeCredentialAccess?: boolean, pairFragment?: string | null }} Flags */
/** @typedef {{ path: string[], env: string, type: string, def: unknown, values?: string[] }} SchemaEntry */
const ENGINES = ["camoufox", "chromium"];
const REMOTE_MODES = ["none", "tailscale-serve"];
const LOCALE_RE = /^[a-z]{2}(-[A-Z]{2})?$/;
const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const SITE_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const PAIR_FRAGMENT_RE = /^[A-Za-z0-9._~-]{1,64}$/;
const INT_RE = /^\d+$/;
const SIGNED_INT_RE = /^-?\d+$/;
const BOOL_RE = /^(1|true|0|false)$/i;
const SECRET_KEY_RE = /token|passphrase|password|secret|key/i;
const BAD_SCHEMES = new Set(["javascript:", "data:", "file:", "http:"]);
/** @type {[string, string, unknown, string[] | undefined][]} */
const SCHEMA_ROWS = [
  ["home", "path", null, undefined],
  ["engine", "enum", "camoufox", ENGINES],
  ["locale", "locale", "en", undefined],
  ["sitesDir", "path", null, undefined],
  ["doneRedirect", "redirect", null, undefined],
  ["ui.port", "port", 9341, undefined],
  ["ui.hosts", "hosts", [], undefined],
  ["ui.pairWindowMin", "minutes", 15, undefined],
  ["ui.maxPairings", "count", 1, undefined],
  ["ui.pairFragment", "pairFragment", null, undefined],
  ["gate.port", "port", 9340, undefined],
  ["remote.mode", "enum", "none", REMOTE_MODES],
  ["remote.servePort", "port", 8445, undefined],
  ["unlockMin", "minutes", 30, undefined],
  ["idleMin", "minutes", 15, undefined],
  ["ttlMin", "minutes", 30, undefined],
  ["agent.input", "boolean", true, undefined],
  ["agent.unsafeCredentialAccess", "boolean", false, undefined],
];
/** @type {SchemaEntry[]} */
const SCHEMA = SCHEMA_ROWS.map(([p, type, def, values]) => {
  const env = `TAPIN_${p
    .replaceAll(".", "_")
    .replace(/[A-Z]/g, (c) => `_${c}`)
    .toUpperCase()}`;
  return { path: p.split("."), env, type, def, values };
});
const BY_PATH = new Map(SCHEMA.map((e) => [e.path.join("."), e]));
const BY_ENV = new Map(SCHEMA.map((e) => [e.env, e]));
/** @param {string} at @param {string} expect @param {unknown} v @returns {never} */
function bad(at, expect, v) {
  throw new ConfigError(`${at}: expected ${expect}, got ${JSON.stringify(v) ?? String(v)}`);
}
/** @param {unknown} e @returns {string} */
function msgOf(e) {
  return e instanceof Error ? e.message : String(e);
}
/** @param {unknown} v @returns {v is Record<string, unknown>} */
function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
/** @param {Record<string, unknown>} target @param {string[]} keys @param {unknown} value */
function setDeep(target, keys, value) {
  /** @type {Record<string, unknown>} */
  let node = target;
  for (let i = 0; i < keys.length - 1; i++) {
    const key = keys[i];
    if (!isPlainObject(node[key])) node[key] = {};
    node = /** @type {Record<string, unknown>} */ (node[key]);
  }
  node[keys[keys.length - 1]] = value;
}
/** @param {unknown} value @returns {unknown} */
function deepFreeze(value) {
  if (isPlainObject(value) || Array.isArray(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}
/** @param {Record<string, unknown>} target @param {Record<string, unknown>} source */
function mergeInto(target, source) {
  for (const [key, value] of Object.entries(source)) {
    if (isPlainObject(value) && isPlainObject(target[key])) mergeInto(target[key], value);
    else target[key] = value;
  }
}
/** @param {unknown} v @param {string} at @param {number} min @param {number} max @param {string} w @returns {number} */
function intIn(v, at, min, max, w) {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    return bad(at, `${w} in ${min}..${max}`, v);
  }
  return v;
}
/** @type {Record<string, (value: unknown, at: string) => unknown>} */
const VALIDATORS = {
  port: (v, at) => intIn(v, at, 1, 65535, "integer port"),
  minutes: (v, at) => intIn(v, at, 1, 1440, "integer minutes"),
  count: (v, at) => intIn(v, at, 1, Number.MAX_SAFE_INTEGER, "positive integer"),
  boolean: (v, at) => (typeof v === "boolean" ? v : bad(at, "true|false", v)),
  locale: (v, at) =>
    typeof v === "string" && LOCALE_RE.test(v) ? v : bad(at, "locale en or en-US", v),
  path: (v, at) => (typeof v === "string" && v.trim() !== "" ? v : bad(at, "non-empty path", v)),
  hosts: (v, at) => {
    if (!Array.isArray(v) || !v.every((h) => typeof h === "string" && HOSTNAME_RE.test(h))) {
      return bad(at, "bare hostnames (no scheme/path/wildcard)", v);
    }
    return [...v];
  },
  pairFragment: (v, at) => {
    if (v === null) return null;
    if (typeof v === "string" && PAIR_FRAGMENT_RE.test(v)) return v;
    return bad(at, "null or a fragment of 1..64 chars [A-Za-z0-9._~-]", v);
  },
  redirect: (v, at) => {
    if (v === null) return null;
    if (typeof v !== "string" || v === "") return bad(at, "null or a URL", v);
    let url;
    try {
      url = new URL(v);
    } catch {
      return bad(at, "a valid URL", v);
    }
    if (BAD_SCHEMES.has(url.protocol.toLowerCase())) return bad(at, "https: or an app scheme", v);
    const h = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const named = ["localhost", "::1", "0.0.0.0"].includes(h) || h.endsWith(".localhost");
    if (url.hostname === "" || named || /^127\./.test(h)) return bad(at, "a non-loopback host", v);
    return v;
  },
};
/** @param {SchemaEntry} entry @param {unknown} value @param {string} at @returns {unknown} */
function validateLeaf(entry, value, at) {
  if (entry.type === "enum") {
    if (typeof value !== "string" || !entry.values || !entry.values.includes(value)) {
      return bad(at, `one of ${(entry.values ?? []).join("|")}`, value);
    }
    return value;
  }
  return VALIDATORS[entry.type](value, at);
}
/** @param {SchemaEntry} entry @param {string} raw @returns {unknown} */
function coerceEnv(entry, raw) {
  if (entry.type === "boolean") {
    if (!BOOL_RE.test(raw)) return bad(entry.env, "boolean 1|true|0|false (ci)", raw);
    return raw === "1" || raw.toLowerCase() === "true";
  }
  if (entry.type === "port" || entry.type === "minutes" || entry.type === "count") {
    if (!INT_RE.test(raw)) return bad(entry.env, "an integer", raw);
    return Number(raw);
  }
  if (entry.type === "hosts") return raw.split(",").map((h) => h.trim());
  return raw;
}
/** @param {NodeJS.ProcessEnv} env @returns {Record<string, unknown>} */
function readEnvLayer(env) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [name, raw] of Object.entries(env)) {
    if (!name.startsWith("TAPIN_") || name === "TAPIN_CONFIG" || !raw) continue;
    const entry = BY_ENV.get(name);
    if (!entry) {
      if (SECRET_KEY_RE.test(name)) {
        throw new ConfigError(`${name} looks secret-like; secrets are never read from env/config`);
      }
      throw new ConfigError(`unknown env var "${name}" (known: TAPIN_*, e.g. TAPIN_UI_PORT)`);
    }
    const at = entry.path.join(".");
    setDeep(out, entry.path, validateLeaf(entry, coerceEnv(entry, String(raw)), at));
  }
  return out;
}
/** @param {unknown} node @param {string} prefix @param {Record<string, unknown>} out @param {string} file */
function readFileNode(node, prefix, out, file) {
  if (!isPlainObject(node)) throw new ConfigError(`${file}: ${prefix || "root"} not a JSON object`);
  for (const [key, value] of Object.entries(node)) {
    const at = prefix === "" ? key : `${prefix}.${key}`;
    if (SECRET_KEY_RE.test(key)) {
      throw new ConfigError(`${at}: config files never hold secrets ("${key}" in ${file})`);
    }
    const entry = BY_PATH.get(at);
    if (entry) {
      if (isPlainObject(value)) throw new ConfigError(`${at}: expected ${entry.type}, not object`);
      setDeep(out, entry.path, validateLeaf(entry, value, at));
    } else if (SCHEMA.some((e) => e.path.join(".").startsWith(`${at}.`))) {
      readFileNode(value, at, out, file);
    } else {
      throw new ConfigError(`unknown config key "${at}" in ${file}`);
    }
  }
}
/** @param {string} f @param {boolean} explicit @param {(file: string) => string | Buffer} readFile @returns {Record<string, unknown> | null} */
function readConfigFile(f, explicit, readFile) {
  let text;
  try {
    text = String(readFile(f));
  } catch (err) {
    const e = /** @type {NodeJS.ErrnoException} */ (err);
    if (e && e.code === "ENOENT") {
      if (explicit) throw new ConfigError(`config file not found: ${f}`, { cause: err });
      return null;
    }
    throw new ConfigError(`cannot read config file ${f}: ${msgOf(err)}`, { cause: err });
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new ConfigError(`config file ${f} is not valid JSON: ${msgOf(err)}`, { cause: err });
  }
  /** @type {Record<string, unknown>} */
  const layer = {};
  readFileNode(parsed, "", layer, f);
  return layer;
}
/** @type {Record<string, { key: string, path?: string, type: string, values?: string[] }>} */
const FLAG_SPECS = {
  "--config": { key: "config", type: "string" },
  "--engine": { key: "engine", path: "engine", type: "enum", values: ENGINES },
  "--site": { key: "site", type: "csv" },
  "--locale": { key: "locale", path: "locale", type: "locale" },
  "--home": { key: "home", path: "home", type: "string" },
  "--ui-port": { key: "uiPort", path: "ui.port", type: "port" },
  "--gate-port": { key: "gatePort", path: "gate.port", type: "port" },
  "--remote": { key: "remote", path: "remote.mode", type: "enum", values: REMOTE_MODES },
  "--unsafe-credential-access": {
    key: "unsafeCredentialAccess",
    path: "agent.unsafeCredentialAccess",
    type: "flag",
  },
  "--pair-fragment": { key: "pairFragment", path: "ui.pairFragment", type: "pairFragment" },
};
/** @type {Record<string, (spec: { values?: string[] }, value: string, name: string) => unknown>} */
const FLAG_PARSERS = {
  enum: (spec, value, name) => {
    const ok = spec.values?.includes(value) ?? false;
    return ok ? value : bad(name, `one of ${spec.values?.join("|")}`, value);
  },
  csv: (_s, value, name) => {
    const ids = value.split(",").map((x) => x.trim());
    for (const id of ids) if (!SITE_ID_RE.test(id)) return bad(name, "a valid site id", id);
    return ids;
  },
  port: (_s, value, name) => {
    if (!SIGNED_INT_RE.test(value)) return bad(name, "an integer port", value);
    return VALIDATORS.port(Number(value), name);
  },
  locale: (_s, value, name) => VALIDATORS.locale(value, name),
  string: (_s, value, name) => (value === "" ? bad(name, "a non-empty value", value) : value),
  flag: (_s, value, name) => {
    if (!BOOL_RE.test(value)) return bad(name, "boolean 1|true|0|false", value);
    return value === "1" || value.toLowerCase() === "true";
  },
  pairFragment: (_s, value, name) => VALIDATORS.pairFragment(value, name),
};

/** @param {string[]} argv @returns {Flags} */
export function parseFlags(argv) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const spec = FLAG_SPECS[name];
    if (!spec) {
      const msg = name.startsWith("--") ? `unknown flag "${name}"` : `unexpected arg "${arg}"`;
      throw new ConfigError(msg);
    }
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    let value = inline;
    if (value === undefined && spec.type !== "flag") {
      if (i + 1 >= argv.length) throw new ConfigError(`flag "${name}" requires a value`);
      value = String(argv[++i]);
    }
    out[spec.key] = FLAG_PARSERS[spec.type](spec, value ?? "true", name);
  }
  return /** @type {Flags} */ (out);
}

/** @param {{ env?: NodeJS.ProcessEnv, platform?: string, homedir?: string }} [options] @returns {string} */
export function defaultHome(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.homedir ?? os.homedir();
  const tapinHome = env.TAPIN_HOME || undefined;
  if (tapinHome !== undefined) return path.resolve(tapinHome);
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.resolve(path.join(local, "tapin"));
  }
  const xdg = env.XDG_STATE_HOME || undefined;
  if (xdg !== undefined) return path.resolve(path.join(xdg, "tapin"));
  return path.resolve(path.join(home, ".local", "state", "tapin"));
}

/** @param {Flags} flags @returns {Record<string, unknown>} */
function flagsToLayer(flags) {
  /** @type {Record<string, unknown>} */
  const out = {};
  const f = /** @type {Record<string, unknown>} */ (flags);
  for (const spec of Object.values(FLAG_SPECS)) {
    if (spec.path && f[spec.key] !== undefined) setDeep(out, spec.path.split("."), f[spec.key]);
  }
  return out;
}
/** @param {Record<string, unknown>} layer @param {string} base */
function absolutizePaths(layer, base) {
  for (const key of ["home", "sitesDir"]) {
    const value = layer[key];
    if (typeof value === "string") layer[key] = path.resolve(base, value);
  }
}
/** @param {LoadConfigOptions} options @returns {{ argv: string[], env: NodeJS.ProcessEnv, platform: string, homedir: string, readFile: (file: string) => string | Buffer, cwd: string, flags: Flags }} */
function normOptions(options) {
  const argv = options.argv ?? [];
  const env = options.env ?? process.env;
  return {
    argv,
    env,
    platform: options.platform ?? process.platform,
    homedir: options.homedir ?? os.homedir(),
    readFile: options.readFile ?? fs.readFileSync,
    cwd: options.cwd ?? process.cwd(),
    flags: parseFlags(argv),
  };
}
/** @param {NodeJS.ProcessEnv} env @param {string} platform @param {string} homedir @returns {Record<string, unknown>} */
function defaultConfig(env, platform, homedir) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const entry of SCHEMA) {
    const def = Array.isArray(entry.def) ? [...entry.def] : entry.def;
    setDeep(out, entry.path, def);
  }
  setDeep(out, ["home"], defaultHome({ env, platform, homedir }));
  const pkgRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  setDeep(out, ["sitesDir"], path.join(pkgRoot, "sites"));
  return out;
}

/** @param {LoadConfigOptions} [options] @returns {Config} */
export function loadConfig(options = {}) {
  const o = normOptions(options);
  const explicit = o.flags.config ?? (o.env.TAPIN_CONFIG || undefined);
  const homeBase = o.flags.home ?? (o.env.TAPIN_HOME || undefined) ?? defaultHome(o);
  const homeForFile = path.resolve(o.cwd, homeBase);
  const filePath =
    explicit !== undefined ? path.resolve(o.cwd, explicit) : path.join(homeForFile, "config.json");
  const config = defaultConfig(o.env, o.platform, o.homedir);
  const fileLayer = readConfigFile(filePath, explicit !== undefined, o.readFile);
  if (fileLayer !== null) {
    absolutizePaths(fileLayer, path.dirname(filePath));
    mergeInto(config, fileLayer);
  }
  const envLayer = readEnvLayer(o.env);
  absolutizePaths(envLayer, o.cwd);
  mergeInto(config, envLayer);
  const flagLayer = flagsToLayer(o.flags);
  absolutizePaths(flagLayer, o.cwd);
  mergeInto(config, flagLayer);
  config.home = path.resolve(o.cwd, /** @type {string} */ (config.home));
  config.sitesDir = path.resolve(o.cwd, /** @type {string} */ (config.sitesDir));
  return /** @type {Config} */ (deepFreeze(config));
}

/** @returns {string} */
export function configSchemaSummary() {
  const lines = ["tapin config keys (precedence: defaults < file < env < CLI flags):"];
  for (const entry of SCHEMA) {
    const def = JSON.stringify(entry.def) ?? String(entry.def);
    lines.push(`  ${entry.path.join(".")} (${entry.type}) = ${def}; env ${entry.env}`);
  }
  lines.push(`  CLI flags: ${Object.keys(FLAG_SPECS).join(" ")}`);
  return lines.join("\n");
}

/** @param {Config} config @returns {string[]} */
export function securityWarnings(config) {
  /** @type {string[]} */
  const warnings = [];
  if (config.agent.unsafeCredentialAccess) {
    warnings.push("SECURITY WARNING: unsafeCredentialAccess ON; agent can read credentials");
  }
  if (config.remote.mode === "tailscale-serve") {
    warnings.push("SECURITY WARNING: tailscale-serve exposes stack beyond localhost");
  }
  return warnings;
}
