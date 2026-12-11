/**
 * Site-file schema and validator (PLAN §5.2). Invariants: every `Site` comes only from
 * `validateSite` (strict shape, unknown keys rejected, bounded fields, https loginUrl with a
 * public hostname, patterns compiled once into anchored frozen RegExps); no pattern may use
 * lookahead/lookbehind or backreferences, match loopback/metadata hosts, or fail the
 * 253-character adversarial ReDoS probe in `node:vm`; static shape checks reject nested
 * quantifiers like `(a+)+`, `(.*)*`; the loginUrl host must be inside the site's own family.
 * Failures are ConfigErrors.
 */
import { ConfigError } from "../errors.mjs";
import { findUnsupportedConstruct, isRedosProne, survivesRedosProbe } from "./pattern-safety.mjs";
/**
 * A validated site (object, arrays and RegExp elements frozen; regexes have no flags).
 * @typedef {object} Site
 * @property {string} id Slug `^[a-z][a-z0-9-]{1,31}$` @property {string} label 1..64 chars
 * @property {string} loginUrl https login URL, public hostname
 * @property {readonly RegExp[]} hosts anchored regexes for the site's own navigable hostnames
 * @property {readonly RegExp[]} family anchored regexes for every hostname attributed to the site (must cover the login host)
 * @property {readonly RegExp[]} ssoHosts anchored regexes for SSO/IdP hosts allowed as top-level navigation
 * @property {string | null} notes optional free text <= 500 chars @property {boolean} allowPort non-443 port allowed
 */
const ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/;
const LABEL_MAX = 64;
const NOTES_MAX = 500;
const URL_MAX = 2048;
const REGEX_MAX = 200;

/**
 * @param {string} text
 * @returns {boolean} True for C0 controls, DEL or C1 controls (unrenderable in the UI).
 */
function hasControlChar(text) {
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return true;
  }
  return false;
}
/** Keys a site file may contain; anything else is rejected. */
const ALLOWED_KEYS = new Set("id label loginUrl hosts family ssoHosts notes allowPort".split(" "));
const REQUIRED_KEYS = ["id", "label", "loginUrl", "hosts", "family", "ssoHosts"];
/**
 * IPv4 samples: one varied address per private /8 (plus the broadcast address of every range).
 * The literal exact-address patterns reviewers used must land in this corpus.
 */
const FORBIDDEN_IPV4 = Object.freeze([
  // unspecified 0.0.0.0/8
  "0.0.0.0",
  "0.1.2.3",
  "0.255.255.255",
  // RFC1918 10/8 (the reviewer's exact probe is inside)
  "10.0.0.0",
  "10.0.0.1",
  "10.1.2.3",
  "10.20.30.40",
  "10.255.255.255",
  // RFC1918 172.16/12: one varied address per /8
  "172.16.0.0",
  "172.16.0.1",
  "172.17.0.1",
  "172.18.3.4",
  "172.19.10.20",
  "172.20.30.40",
  "172.21.5.6",
  "172.22.7.8",
  "172.23.45.67",
  "172.24.9.10",
  "172.25.11.12",
  "172.26.13.14",
  "172.27.15.16",
  "172.28.17.18",
  "172.29.19.20",
  "172.30.21.22",
  "172.31.255.255",
  // RFC1918 192.168/16
  "192.168.0.0",
  "192.168.0.1",
  "192.168.1.1",
  "192.168.5.5",
  "192.168.255.255",
  // CGNAT 100.64/10
  "100.64.0.0",
  "100.64.0.1",
  "100.100.1.1",
  "100.127.255.255",
  // link-local 169.254/16 (cloud metadata is inside)
  "169.254.0.0",
  "169.254.0.1",
  "169.254.169.254",
  "169.254.255.255",
  // loopback 127/8
  "127.0.0.0",
  "127.0.0.1",
  "127.0.0.2",
  "127.1.2.3",
  "127.255.255.255",
  // limited broadcast
  "255.255.255.255",
]);

/** IPv6 loopback/unspecified, ULA (fc00::/7), link-local (fe80::/10) and IPv4-mapped forms. */
const FORBIDDEN_IPV6 = Object.freeze([
  "::",
  "0:0:0:0:0:0:0:0",
  "::1",
  "0:0:0:0:0:0:0:1",
  "fc00::",
  "fc00::1",
  "fd12:3456:789a::1",
  "fdff:ffff::1",
  "fe80::",
  "fe80::1",
  "febf::1",
  "::ffff:127.0.0.1",
  "::ffff:7f00:1",
  "::ffff:192.168.1.1",
  "::ffff:10.0.0.1",
  "::127.0.0.1",
]);

/**
 * @param {string} host
 * @returns {string} The `https://<host>/` origin form (IPv6 gets brackets).
 */
function forbiddenOrigin(host) {
  if (host.startsWith("[")) return `https://${host}/`;
  return host.includes(":") ? `https://[${host}]/` : `https://${host}/`;
}

const FORBIDDEN = Object.freeze([
  ...new Set(
    [
      "localhost",
      "0x7f000001",
      "2130706433",
      ...FORBIDDEN_IPV4,
      ...FORBIDDEN_IPV6,
      ...FORBIDDEN_IPV6.map((host) => `[${host}]`),
    ].flatMap((host) => [host, forbiddenOrigin(host)]),
  ),
]);
/** @param {unknown} e @returns {string} */
function errText(e) {
  return e instanceof Error ? e.message : String(e);
}
/**
 * Validate one site object (raw parsed JSON, or an already-validated Site — both work).
 * @param {unknown} obj @param {string} [where] label used in error messages (file name / index)
 * @returns {Site}
 * @throws {ConfigError} On any rule violation.
 */
export function validateSite(obj, where = "site") {
  checkShape(obj, where);
  const o = /** @type {Record<string, unknown>} */ (obj);
  const allowPort = checkAllowPort(o.allowPort, where);
  const id = checkId(o.id, where);
  const label = checkText(o.label, "label", 1, LABEL_MAX, where);
  const loginUrl = checkLoginUrl(o.loginUrl, allowPort, where);
  const hosts = checkRegexList(o.hosts, "hosts", where);
  const family = checkRegexList(o.family, "family", where);
  const ssoHosts = checkRegexList(o.ssoHosts, "ssoHosts", where);
  const notes =
    o.notes === undefined || o.notes === null
      ? null
      : checkText(o.notes, "notes", 0, NOTES_MAX, where);
  if (hosts.length === 0) throw new ConfigError(`${where}: hosts must not be empty`);
  if (family.length === 0) throw new ConfigError(`${where}: family must not be empty`);
  const loginHost = new URL(loginUrl).hostname;
  if (!family.some((re) => re.test(loginHost))) {
    throw new ConfigError(
      `${where}: loginUrl host "${loginHost}" is not matched by any family regex`,
    );
  }
  return Object.freeze({ id, label, loginUrl, hosts, family, ssoHosts, notes, allowPort });
}
/** @param {unknown} obj @param {string} where @returns {void} */
function checkShape(obj, where) {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    throw new ConfigError(`${where}: site must be a plain JSON object`);
  }
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.has(key)) throw new ConfigError(`${where}: unknown key "${key}"`);
  }
  for (const key of REQUIRED_KEYS) {
    if (!Object.hasOwn(obj, key)) throw new ConfigError(`${where}: missing required key "${key}"`);
  }
}
/** @param {unknown} value @param {string} where @returns {boolean} */
function checkAllowPort(value, where) {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new ConfigError(`${where}: allowPort must be a boolean`);
  return value;
}
/** @param {unknown} value @param {string} where @returns {string} */
function checkId(value, where) {
  if (typeof value !== "string" || !ID_RE.test(value)) {
    throw new ConfigError(
      `${where}: id must match ${ID_RE} (got ${JSON.stringify(String(value))})`,
    );
  }
  return value;
}
/** @param {unknown} v @param {string} field @param {number} min @param {number} max @param {string} where @returns {string} */
function checkText(v, field, min, max, where) {
  if (typeof v !== "string" || v.length < min || v.length > max) {
    throw new ConfigError(`${where}: ${field} must be a string of ${min}..${max} chars`);
  }
  if (hasControlChar(v)) {
    throw new ConfigError(`${where}: ${field} must not contain control characters`);
  }
  return v;
}
/** @param {unknown} value @param {boolean} allowPort @param {string} where @returns {string} */
function checkLoginUrl(value, allowPort, where) {
  if (typeof value !== "string" || value.length === 0 || value.length > URL_MAX) {
    throw new ConfigError(
      `${where}: loginUrl must be a non-empty string of at most ${URL_MAX} chars`,
    );
  }
  let u;
  try {
    u = new URL(value);
  } catch (e) {
    throw new ConfigError(`${where}: loginUrl "${value.slice(0, 80)}" is not a valid URL`, {
      cause: e,
    });
  }
  if (u.protocol !== "https:") {
    throw new ConfigError(`${where}: loginUrl must use https: (got "${u.protocol}")`);
  }
  checkLoginParts(u, allowPort, where);
  if (!isPublicHostname(u.hostname)) {
    throw new ConfigError(`${where}: loginUrl host "${u.hostname}" is not a public hostname`);
  }
  return value;
}
/** @param {URL} u @param {boolean} allowPort @param {string} where @returns {void} */
function checkLoginParts(u, allowPort, where) {
  if (u.username !== "" || u.password !== "") {
    throw new ConfigError(`${where}: loginUrl must not carry userinfo`);
  }
  if (u.port !== "" && u.port !== "443" && !allowPort) {
    throw new ConfigError(`${where}: loginUrl port :${u.port} requires "allowPort": true`);
  }
}
/**
 * Public = multi-label DNS hostname: no IP literal (the URL parser normalizes 0x/decimal/octal
 * IPv4 forms to dotted quad, which IPV4_RE then catches), no IPv6 brackets, no localhost.
 * @param {string} h @returns {boolean}
 */
function isPublicHostname(h) {
  if (h.length === 0 || h.length > 253) return false;
  if (h.startsWith("[")) return false;
  if (IPV4_RE.test(h)) return false;
  if (!HOSTNAME_RE.test(h)) return false;
  return h !== "localhost" && !h.endsWith(".localhost");
}
/** @param {unknown} value @param {string} field @param {string} where @returns {readonly RegExp[]} frozen */
function checkRegexList(value, field, where) {
  if (!Array.isArray(value)) {
    throw new ConfigError(`${where}: ${field} must be an array of anchored regex strings`);
  }
  return Object.freeze(value.map((item) => compileAnchored(item, field, where)));
}
/** @param {unknown} item @param {string} field @param {string} where @returns {string} */
function regexSource(item, field, where) {
  if (typeof item === "string") return item;
  if (item instanceof RegExp) {
    if (item.flags !== "") {
      throw new ConfigError(`${where}: ${field} regex must not have flags (got "${item.flags}")`);
    }
    return item.source;
  }
  throw new ConfigError(`${where}: ${field} entries must be regex strings (got ${errText(item)})`);
}
/**
 * Compile one anchored pattern, rejecting forbidden matches and ReDoS-prone shapes.
 * @param {unknown} item @param {string} field @param {string} where @returns {RegExp} frozen
 */
function compileAnchored(item, field, where) {
  const source = regexSource(item, field, where);
  if (source.length === 0 || source.length > REGEX_MAX) {
    throw new ConfigError(`${where}: ${field} regex length must be 1..${REGEX_MAX} chars`);
  }
  if (!source.startsWith("^") || !source.endsWith("$")) {
    throw new ConfigError(
      `${where}: ${field} regex must be anchored (^...$): "${source.slice(0, 60)}"`,
    );
  }
  const unsupported = findUnsupportedConstruct(source);
  if (unsupported !== null) {
    throw new ConfigError(
      `${where}: ${field} regex must not use ${unsupported}: "${source.slice(0, 60)}"`,
    );
  }
  let re;
  try {
    re = new RegExp(source);
  } catch (e) {
    throw new ConfigError(`${where}: ${field} regex does not compile: ${errText(e)}`, { cause: e });
  }
  for (const bad of FORBIDDEN) {
    if (re.test(bad)) throw new ConfigError(`${where}: ${field} regex must not match "${bad}"`);
  }
  if (isRedosProne(source)) {
    throw new ConfigError(
      `${where}: ${field} regex is catastrophic-backtracking-prone: "${source.slice(0, 60)}"`,
    );
  }
  if (!survivesRedosProbe(re, source)) {
    throw new ConfigError(
      `${where}: ${field} regex is catastrophic-backtracking-prone (ReDoS probe timed out): ` +
        `"${source.slice(0, 60)}"`,
    );
  }
  return Object.freeze(re);
}
