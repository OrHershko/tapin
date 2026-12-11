/**
 * `doneRedirect` validation (PLAN §5.1). Kept out of `src/config.mjs` so that module stays
 * within its size budget.
 *
 * Invariants this module protects: the value is null or a parseable URL of at most 2048
 * characters; it carries no userinfo (the value may hold a password, so error messages never
 * echo it), no whitespace or control characters (the WHATWG parser would silently trim them),
 * and no executable, browser-internal or plain-text (`http:`) scheme; the host is required and
 * must not be loopback (the phone opens this link, so a loopback target is the phone itself).
 */

import { isIP } from "node:net";

import { ConfigError } from "./errors.mjs";

/** Schemes that must never be a phone-page Done target (case-insensitive via URL parsing). */
const DENIED_SCHEMES = new Set(
  (
    "about blob brave chrome chrome-extension data edge file ftp ftps http intent javascript " +
    "mailto moz-extension resource sms tel vbscript view-source ws wss"
  )
    .split(" ")
    .map((scheme) => `${scheme}:`),
);

/**
 * @param {string} ch @returns {boolean} true for whitespace, C0, DEL or a C1 control character
 */
function isBadChar(ch) {
  const cp = ch.codePointAt(0) ?? 0;
  return cp <= 0x20 || (cp >= 0x7f && cp <= 0x9f) || /\s/u.test(ch);
}

/**
 * Address helpers copied from the navigation guard (`src/gate/guard.mjs`, owned by another
 * worker) so `doneRedirect` classifies IPv6 exactly like the browser policy. Keep in sync if
 * the guard's parser changes; there is no shared module today.
 */

/** @param {string} text @returns {number[] | null} */
function parseIpv4(text) {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  /** @type {number[]} */
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

/** @param {string} side @returns {number[] | null} */
function parseIpv6Side(side) {
  if (side === "") return [];
  const tokens = side.split(":");
  /** @type {number[]} */
  const words = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.includes(".")) {
      if (index !== tokens.length - 1) return null;
      const octets = parseIpv4(token);
      if (!octets) return null;
      words.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
    words.push(Number.parseInt(token, 16));
  }
  return words;
}

/** @param {string} address @returns {Uint8Array | null} */
function parseIpv6(address) {
  let text = address.toLowerCase();
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const left = parseIpv6Side(halves[0]);
  const right = halves.length === 2 ? parseIpv6Side(halves[1]) : [];
  if (!left || !right) return null;
  let words;
  if (halves.length === 1) {
    if (left.length !== 8) return null;
    words = left;
  } else {
    const zeros = 8 - left.length - right.length;
    if (zeros < 1) return null;
    words = [...left, ...new Array(zeros).fill(0), ...right];
  }
  const bytes = new Uint8Array(16);
  for (let index = 0; index < words.length; index += 1) {
    bytes[index * 2] = words[index] >> 8;
    bytes[index * 2 + 1] = words[index] & 0xff;
  }
  return bytes;
}

/** @param {Uint8Array} bytes @param {ArrayLike<number>} prefix @param {number} bits @returns {boolean} */
function matchesPrefix(bytes, prefix, bits) {
  let remaining = bits;
  for (let index = 0; index < prefix.length && remaining > 0; index += 1) {
    const take = Math.min(8, remaining);
    const mask = (0xff << (8 - take)) & 0xff;
    if ((bytes[index] & mask) !== (prefix[index] & mask)) return false;
    remaining -= take;
  }
  return true;
}

/** IPv4-embedded IPv6 prefixes: compatible, mapped and NAT64. */
const EMBEDDED_PREFIXES = Object.freeze(
  ["::", "::ffff:0:0", "64:ff9b::"].map((prefix) => ({
    bytes: /** @type {Uint8Array} */ (parseIpv6(prefix)),
    bits: 96,
  })),
);

/** @param {Uint8Array} bytes @returns {boolean} */
function isLoopbackIpv6(bytes) {
  if (bytes.every((byte) => byte === 0)) return true; // ::
  if (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return true; // ::1
  for (const prefix of EMBEDDED_PREFIXES) {
    if (!matchesPrefix(bytes, prefix.bytes, prefix.bits)) continue;
    if (bytes[12] === 127) return true;
    if (bytes[12] === 0 && bytes[13] === 0 && bytes[14] === 0 && bytes[15] === 0) return true;
  }
  return false;
}

/**
 * @param {string} hostname WHATWG hostname (brackets kept for IPv6)
 * @returns {boolean} true for an empty host, localhost, loopback/unspecified IPv4 or IPv6,
 *   an IPv4-mapped loopback form, or a `*.localhost` spelling (one trailing dot stripped).
 */
function isLoopbackOrEmptyHost(hostname) {
  const lower = hostname.toLowerCase();
  const stripped = lower.endsWith(".") ? lower.slice(0, -1) : lower;
  // A second trailing dot is not a valid DNS spelling: fail closed.
  if (stripped.endsWith(".")) return true;
  const h = stripped.startsWith("[") && stripped.endsWith("]") ? stripped.slice(1, -1) : stripped;
  if (h === "") return true;
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  const family = isIP(h);
  if (family === 4) return h.startsWith("127.") || h === "0.0.0.0";
  if (family === 6) {
    const bytes = parseIpv6(h);
    return bytes !== null && isLoopbackIpv6(bytes);
  }
  return false;
}

/**
 * Validate a `doneRedirect` value.
 * @param {unknown} value raw value from a config file, env or flag
 * @param {string} at config path used in the error message (`doneRedirect`)
 * @returns {string | null} the original string when valid, null when unset
 * @throws {ConfigError} On any rule violation.
 */
export function validateRedirect(value, at) {
  if (value === null) return null;
  if (typeof value !== "string" || value === "") {
    throw new ConfigError(`${at}: expected null or a URL, got ${typeof value}`);
  }
  if (value.length > 2048) {
    throw new ConfigError(`${at}: must be at most 2048 characters`);
  }
  // Checked before URL parsing: WHATWG URL silently trims leading/trailing whitespace.
  if ([...value].some(isBadChar)) {
    throw new ConfigError(`${at}: must not contain whitespace or control characters`);
  }
  let url;
  try {
    url = new URL(value);
  } catch (e) {
    throw new ConfigError(`${at}: must be a valid URL`, { cause: e });
  }
  // Never echo the value here: it may carry a password.
  if (url.username !== "" || url.password !== "") {
    throw new ConfigError(`${at}: must not contain userinfo`);
  }
  if (DENIED_SCHEMES.has(url.protocol)) {
    throw new ConfigError(`${at}: scheme "${url.protocol.slice(0, -1)}" is not allowed`);
  }
  if (isLoopbackOrEmptyHost(url.hostname)) {
    throw new ConfigError(`${at}: must have a non-loopback host`);
  }
  return value;
}
