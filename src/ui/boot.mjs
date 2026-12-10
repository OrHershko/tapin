/**
 * Boot-message validator for the UI child (PLAN §5.7).
 *
 * Purpose: turn one line of JSON received on stdin into a typed, checked boot object. Secrets
 * arrive only here (never argv/env), so this module is the single gate for their shape.
 *
 * Invariants this module protects:
 * - Unknown keys anywhere in the boot message are rejected; a typo cannot silently disable a
 *   security setting (e.g. `uiHosts` spelled wrong).
 * - Tokens are 24-64 lowercase hex chars; the vault dir is an absolute path; uiHosts are bare
 *   `host[:port]` specs (no scheme, path, wildcard or userinfo).
 * - Host matching is case-insensitive and port-aware: an entry without a port accepts the bare
 *   host or the host at the port the server actually listens on, never a different port.
 */

import path from "node:path";

import { ConfigError } from "../errors.mjs";

const TOKEN_RE = /^[0-9a-f]{24,64}$/;
const SITE_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const LOCALE_RE = /^[a-z]{2}(-[A-Z]{2})?$/;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const IPV6_BODY_RE = /^[0-9a-f:.]+$/i;
const PORT_RE = /^\d{1,5}$/;
const BOOT_KEYS = ["role", "config", "secrets", "gatePort", "vaultDir", "uiHosts", "siteLabels"];
const SECRET_KEYS = ["phoneToken", "pairKey"];

/**
 * @typedef {object} UiSecrets
 * @property {string} phoneToken Phone-role token the UI uses toward the gate.
 * @property {string} pairKey One-use pairing key from the boot message.
 */

/**
 * Normalized UI boot message.
 *
 * @typedef {object} UiBoot
 * @property {"ui"} role
 * @property {import("../config.mjs").Config} config
 * @property {UiSecrets} secrets
 * @property {number} gatePort
 * @property {string} vaultDir
 * @property {string[]} uiHosts
 * @property {Record<string, string>} siteLabels
 */

/** @typedef {{ host: string, port: number | null }} HostSpec */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @param {string} at
 * @returns {Record<string, unknown>}
 */
function record(value, at) {
  if (!isRecord(value)) throw new ConfigError(`boot: ${at} must be an object`);
  return value;
}

/**
 * @param {Record<string, unknown>} obj
 * @param {readonly string[]} allowed
 * @param {string} at
 * @returns {void}
 */
function rejectUnknown(obj, allowed, at) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new ConfigError(`boot: unknown key ${at}${key}`);
  }
}

/**
 * @param {unknown} value
 * @param {string} at
 * @returns {number}
 */
function integer(value, at) {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new ConfigError(`boot: ${at} must be an integer`);
  }
  return value;
}

/**
 * Parse one `host[:port]` spec. Returns null when the spec is not a bare host.
 *
 * @param {unknown} value
 * @returns {HostSpec | null}
 */
export function parseHostSpec(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 255) return null;
  if (value !== value.trim()) return null;
  const split = splitHostPort(value.toLowerCase());
  if (!split || !validHost(split.host)) return null;
  return split;
}

/**
 * @param {string} lower Lowercase `host[:port]`, possibly bracketed IPv6.
 * @returns {HostSpec | null}
 */
function splitHostPort(lower) {
  if (lower.startsWith("[")) {
    const end = lower.indexOf("]");
    if (end < 2) return null;
    const rest = lower.slice(end + 1);
    let port = null;
    if (rest !== "") {
      if (!rest.startsWith(":")) return null;
      port = parsePort(rest.slice(1));
      if (port === null) return null;
    }
    return { host: lower.slice(0, end + 1), port };
  }
  const colon = lower.indexOf(":");
  if (colon === -1) return { host: lower, port: null };
  if (lower.indexOf(":", colon + 1) !== -1) return null;
  const port = parsePort(lower.slice(colon + 1));
  return port === null ? null : { host: lower.slice(0, colon), port };
}

/**
 * @param {string} host
 * @returns {boolean}
 */
function validHost(host) {
  if (host.startsWith("[")) {
    const address = host.slice(1, -1);
    return IPV6_BODY_RE.test(address) && address.includes(":");
  }
  if (host.length === 0 || host.endsWith(".")) return false;
  return host.split(".").every((label) => HOST_LABEL_RE.test(label));
}

/**
 * @param {string} text
 * @returns {number | null}
 */
function parsePort(text) {
  if (!PORT_RE.test(text)) return null;
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : null;
}

/**
 * Compare a request Host header against the allow-list.
 *
 * An entry with a port matches only that exact host:port. An entry without a port matches the
 * bare host and the host at `listenPort` (so `127.0.0.1` also admits `127.0.0.1:<actual port>`),
 * but never another port. Comparison is case-insensitive; IPv6 brackets are preserved.
 *
 * @param {unknown} hostHeader
 * @param {readonly string[]} allowed
 * @param {number} listenPort
 * @returns {boolean}
 */
export function hostAllowed(hostHeader, allowed, listenPort) {
  if (typeof hostHeader !== "string" || hostHeader.length === 0 || hostHeader.length > 255) {
    return false;
  }
  const request = parseHostSpec(hostHeader);
  if (!request) return false;
  for (const entry of allowed) {
    const spec = parseHostSpec(entry);
    if (!spec || spec.host !== request.host) continue;
    if (spec.port === request.port) return true;
    if (spec.port === null && (request.port === null || request.port === listenPort)) return true;
  }
  return false;
}

/**
 * @param {unknown} value
 * @param {string} at
 * @returns {string}
 */
function token(value, at) {
  if (typeof value !== "string" || !TOKEN_RE.test(value)) {
    throw new ConfigError(`boot: ${at} must be 24-64 lowercase hex chars`);
  }
  return value;
}

/**
 * Validate the parts of `Config` the UI child actually reads.
 *
 * @param {unknown} value
 * @returns {import("../config.mjs").Config}
 */
function configPart(value) {
  const cfg = record(value, "config");
  const ui = record(cfg.ui, "config.ui");
  const remote = record(cfg.remote, "config.remote");
  const port = integer(ui.port, "config.ui.port");
  if (port < 0 || port > 65535) throw new ConfigError("boot: config.ui.port out of range");
  const pairWindowMin = integer(ui.pairWindowMin, "config.ui.pairWindowMin");
  if (pairWindowMin < 1 || pairWindowMin > 1440) {
    throw new ConfigError("boot: config.ui.pairWindowMin out of range");
  }
  const maxPairings = integer(ui.maxPairings, "config.ui.maxPairings");
  if (maxPairings < 1) throw new ConfigError("boot: config.ui.maxPairings must be positive");
  checkPairFragment(ui.pairFragment);
  if (remote.mode !== "none" && remote.mode !== "tailscale-serve") {
    throw new ConfigError("boot: config.remote.mode must be none|tailscale-serve");
  }
  if (typeof cfg.locale !== "string" || !LOCALE_RE.test(cfg.locale)) {
    throw new ConfigError("boot: config.locale is invalid");
  }
  if (cfg.doneRedirect !== null && typeof cfg.doneRedirect !== "string") {
    throw new ConfigError("boot: config.doneRedirect must be null or a URL string");
  }
  return /** @type {import("../config.mjs").Config} */ (cfg);
}

/**
 * @param {unknown} value
 * @returns {UiSecrets}
 */
function secretsPart(value) {
  const secrets = record(value, "secrets");
  rejectUnknown(secrets, SECRET_KEYS, "secrets.");
  return {
    phoneToken: token(secrets.phoneToken, "secrets.phoneToken"),
    pairKey: token(secrets.pairKey, "secrets.pairKey"),
  };
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function hostsPart(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) {
    throw new ConfigError("boot: uiHosts must be a non-empty array of host[:port]");
  }
  const out = [];
  for (const entry of value) {
    const spec = parseHostSpec(entry);
    if (!spec) throw new ConfigError(`boot: invalid uiHosts entry ${JSON.stringify(entry)}`);
    out.push(/** @type {string} */ (entry).toLowerCase());
  }
  return out;
}

/**
 * @param {unknown} value
 * @returns {Record<string, string>}
 */
function labelsPart(value) {
  const labels = record(value, "siteLabels");
  /** @type {Record<string, string>} */
  const out = {};
  for (const [id, label] of Object.entries(labels)) {
    if (!SITE_ID_RE.test(id)) throw new ConfigError(`boot: invalid site id ${JSON.stringify(id)}`);
    if (typeof label !== "string" || label.length === 0 || label.length > 100) {
      throw new ConfigError(`boot: invalid label for site ${id}`);
    }
    if (hasControlCharacter(label)) {
      throw new ConfigError(`boot: control character in label for site ${id}`);
    }
    out[id] = label;
  }
  return out;
}

/**
 * Validate one boot message.
 *
 * @param {unknown} raw Parsed JSON value (not a JSON string).
 * @returns {UiBoot} Frozen normalized boot object.
 * @throws {ConfigError} For any missing, extra or malformed field.
 */
export function validateBoot(raw) {
  const boot = record(raw, "message");
  rejectUnknown(boot, BOOT_KEYS, "");
  if (boot.role !== "ui") throw new ConfigError('boot: role must be "ui"');
  const config = configPart(boot.config);
  const secrets = secretsPart(boot.secrets);
  const gatePort = integer(boot.gatePort, "gatePort");
  if (gatePort < 1 || gatePort > 65535) throw new ConfigError("boot: gatePort out of range");
  if (typeof boot.vaultDir !== "string" || !path.isAbsolute(boot.vaultDir)) {
    throw new ConfigError("boot: vaultDir must be an absolute path");
  }
  const uiHosts = hostsPart(boot.uiHosts);
  const siteLabels = labelsPart(boot.siteLabels);
  return Object.freeze({
    role: "ui",
    config,
    secrets,
    gatePort,
    vaultDir: boot.vaultDir,
    uiHosts,
    siteLabels,
  });
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function hasControlCharacter(text) {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * The optional `#fragment` appended to the pairing link (an app hand-off marker).
 *
 * @param {unknown} value
 * @returns {void}
 */
function checkPairFragment(value) {
  if (value === undefined || value === null) return;
  if (typeof value !== "string" || !/^[A-Za-z0-9._~-]{1,64}$/.test(value)) {
    throw new ConfigError("boot: config.ui.pairFragment is invalid");
  }
}
