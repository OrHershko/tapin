/**
 * Gate boot-message validation (PLAN §5.7).
 *
 * Purpose: the supervisor writes exactly one JSON line to the gate's stdin; this module is
 * the hand-written validator the child runs before it trusts anything in that line.
 *
 * Invariants this module protects:
 * - unknown keys are rejected at every level, so a future field cannot silently reach gate
 *   logic without a validator update;
 * - tokens are 24-64 lowercase hex and MUST differ, otherwise the agent could call the phone
 *   role's unlock routes (PLAN §4/I2);
 * - `vaultDir` and `outDir` are absolute; relative paths would resolve against an
 *   unpredictable cwd;
 * - every id in `sites` is well-formed and unique, and `startSite` is one of them;
 * - the config object is the PLAN §5.1 shape, including all keys the gate reads.
 */

import path from "node:path";

import { ConfigError } from "../errors.mjs";
import { isTokenShape } from "./tokens.mjs";

/**
 * Resolved gate boot message.
 *
 * @typedef {object} GateBoot
 * @property {"gate"} role
 * @property {import("../config.mjs").Config} config
 * @property {{ agentToken: string, phoneToken: string }} secrets
 * @property {string[]} sites
 * @property {string} startSite
 * @property {string} vaultDir
 * @property {string} outDir
 */

/** Invalid boot message: the child exits with code 2. */
export class BootError extends ConfigError {
  /**
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, options);
    this.name = "BootError";
    this.code = "BOOT_ERROR";
  }
}

const SITE_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const LOCALE_RE = /^[a-z]{2}(-[A-Z]{2})?$/;
const CONFIG_KEYS = new Set([
  "home",
  "engine",
  "locale",
  "sitesDir",
  "doneRedirect",
  "ui",
  "gate",
  "remote",
  "unlockMin",
  "idleMin",
  "ttlMin",
  "agent",
]);
const PAIR_FRAGMENT_RE = /^[A-Za-z0-9._~-]{1,64}$/;
const UI_KEYS = new Set(["port", "hosts", "pairWindowMin", "maxPairings", "pairFragment"]);
const GATE_KEYS = new Set(["port"]);
const REMOTE_KEYS = new Set(["mode", "servePort"]);
const AGENT_KEYS = new Set(["input", "unsafeCredentialAccess"]);
const BOOT_KEYS = new Set([
  "role",
  "config",
  "secrets",
  "sites",
  "startSite",
  "vaultDir",
  "outDir",
]);
const SECRET_KEYS = new Set(["agentToken", "phoneToken"]);

/**
 * @param {string} at
 * @param {string} expect
 * @param {unknown} value
 * @returns {never}
 */
function bad(at, expect, value) {
  throw new BootError(`${at}: expected ${expect}, got ${JSON.stringify(value) ?? String(value)}`);
}

/**
 * @param {unknown} value
 * @param {string} at
 * @returns {Record<string, unknown>}
 */
function plainObject(value, at) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return bad(at, "a plain object", value);
  }
  return /** @type {Record<string, unknown>} */ (value);
}

/**
 * @param {Record<string, unknown>} value
 * @param {ReadonlySet<string>} allowed
 * @param {string} at
 * @returns {void}
 */
function onlyKeys(value, allowed, at) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new BootError(`${at}: unknown key "${key}"`);
  }
}

/**
 * @param {unknown} value
 * @param {string} at
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function integer(value, at, min, max) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    return bad(at, `an integer in ${min}..${max}`, value);
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} at
 * @returns {string}
 */
function nonEmptyString(value, at) {
  if (typeof value !== "string" || value.trim() === "") return bad(at, "a non-empty string", value);
  return value;
}

/**
 * @param {unknown} value
 * @param {string} at
 * @returns {string}
 */
function absolutePath(value, at) {
  const text = nonEmptyString(value, at);
  if (!path.isAbsolute(text)) return bad(at, "an absolute path", value);
  return text;
}

/**
 * @param {unknown} value
 * @param {string} at
 * @returns {string[]}
 */
function hostList(value, at) {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    return bad(at, "an array of host strings", value);
  }
  return [.../** @type {string[]} */ (value)];
}

/**
 * @param {Record<string, unknown>} ui
 * @returns {void}
 */
function checkUi(ui) {
  onlyKeys(ui, UI_KEYS, "config.ui");
  integer(ui.port, "config.ui.port", 1, 65535);
  hostList(ui.hosts, "config.ui.hosts");
  integer(ui.pairWindowMin, "config.ui.pairWindowMin", 1, 1440);
  integer(ui.maxPairings, "config.ui.maxPairings", 1, Number.MAX_SAFE_INTEGER);
  if (ui.pairFragment !== undefined) {
    const frag = ui.pairFragment;
    if (frag !== null && (typeof frag !== "string" || !PAIR_FRAGMENT_RE.test(frag))) {
      bad("config.ui.pairFragment", "null or 1..64 chars of [A-Za-z0-9._~-]", frag);
    }
  }
}

/**
 * @param {Record<string, unknown>} remote
 * @returns {void}
 */
function checkRemote(remote) {
  onlyKeys(remote, REMOTE_KEYS, "config.remote");
  if (remote.mode !== "none" && remote.mode !== "tailscale-serve") {
    bad("config.remote.mode", '"none" or "tailscale-serve"', remote.mode);
  }
  integer(remote.servePort, "config.remote.servePort", 1, 65535);
}

/**
 * @param {Record<string, unknown>} agent
 * @returns {void}
 */
function checkAgent(agent) {
  onlyKeys(agent, AGENT_KEYS, "config.agent");
  for (const key of AGENT_KEYS) {
    if (typeof agent[key] !== "boolean") bad(`config.agent.${key}`, "true|false", agent[key]);
  }
}

/**
 * Validate the subset of `Config` the gate reads.
 *
 * @param {unknown} value
 * @returns {import("../config.mjs").Config}
 */
function checkConfig(value) {
  const config = plainObject(value, "config");
  onlyKeys(config, CONFIG_KEYS, "config");
  for (const key of ["home", "sitesDir"]) nonEmptyString(config[key], `config.${key}`);
  if (config.engine !== "camoufox" && config.engine !== "chromium") {
    bad("config.engine", '"camoufox" or "chromium"', config.engine);
  }
  if (typeof config.locale !== "string" || !LOCALE_RE.test(config.locale)) {
    bad("config.locale", "a locale like en or en-US", config.locale);
  }
  if (config.doneRedirect !== null && typeof config.doneRedirect !== "string") {
    bad("config.doneRedirect", "null or a URL string", config.doneRedirect);
  }
  checkUi(plainObject(config.ui, "config.ui"));
  const gate = plainObject(config.gate, "config.gate");
  onlyKeys(gate, GATE_KEYS, "config.gate");
  integer(gate.port, "config.gate.port", 0, 65535);
  checkRemote(plainObject(config.remote, "config.remote"));
  for (const key of ["unlockMin", "idleMin", "ttlMin"]) {
    integer(config[key], `config.${key}`, 1, 1440);
  }
  checkAgent(plainObject(config.agent, "config.agent"));
  return /** @type {import("../config.mjs").Config} */ (config);
}

/**
 * @param {unknown} value
 * @returns {{ agentToken: string, phoneToken: string }}
 */
function checkSecrets(value) {
  const secrets = plainObject(value, "secrets");
  onlyKeys(secrets, SECRET_KEYS, "secrets");
  for (const key of SECRET_KEYS) {
    const token = secrets[key];
    if (typeof token !== "string" || !isTokenShape(token)) {
      bad(`secrets.${key}`, "24-64 lowercase hex characters", token);
    }
  }
  const agentToken = /** @type {string} */ (secrets.agentToken);
  const phoneToken = /** @type {string} */ (secrets.phoneToken);
  if (agentToken === phoneToken) {
    throw new BootError("secrets: agentToken and phoneToken must differ");
  }
  return { agentToken, phoneToken };
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function checkSites(value) {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((id) => typeof id === "string" && SITE_ID_RE.test(id))
  ) {
    return bad("sites", "a non-empty array of site ids", value);
  }
  const sites = /** @type {string[]} */ (value);
  if (new Set(sites).size !== sites.length) throw new BootError("sites: duplicate site id");
  return [...sites];
}

/**
 * Validate and normalize the one-line gate boot message.
 *
 * @param {unknown} input Parsed JSON value from stdin.
 * @returns {GateBoot}
 * @throws {BootError} For every shape or value violation.
 */
export function validateBootMessage(input) {
  const boot = plainObject(input, "boot");
  onlyKeys(boot, BOOT_KEYS, "boot");
  if (boot.role !== "gate") bad("role", '"gate"', boot.role);
  const config = checkConfig(boot.config);
  const secrets = checkSecrets(boot.secrets);
  const sites = checkSites(boot.sites);
  if (typeof boot.startSite !== "string" || !sites.includes(boot.startSite)) {
    bad("startSite", "a site id that is listed in sites", boot.startSite);
  }
  const vaultDir = absolutePath(boot.vaultDir, "vaultDir");
  const outDir = absolutePath(boot.outDir, "outDir");
  return { role: "gate", config, secrets, sites, startSite: boot.startSite, vaultDir, outDir };
}
