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
 * @param {string} hostname WHATWG hostname (brackets kept for IPv6)
 * @returns {boolean} true for an empty host, localhost, ::1, 0.0.0.0, *.localhost or 127.x
 */
function isLoopbackOrEmptyHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "") return true;
  return (
    ["localhost", "::1", "0.0.0.0"].includes(h) || h.endsWith(".localhost") || /^127\./.test(h)
  );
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
