/**
 * Input helpers shared by the local vault routes.
 *
 * Purpose: keep request-body parsing, the passphrase-strength policy, site-list validation and
 * error-code extraction identical across enroll/unlock/passkey handlers.
 *
 * Invariants:
 * - `parseBody` never throws and treats invalid/empty JSON as null (the caller refuses as a
 *   malformed attempt).
 * - `strongPass` is the enrollment policy only (20+ chars, 3 classes, no whitespace).
 * - `sitesOf` delegates to the frozen vault `parseSites` with the boot site-id list.
 */

import { parseSites } from "../vault/index.mjs";

/**
 * @param {unknown} raw
 * @returns {Record<string, unknown> | null}
 */
export function parseBody(raw) {
  try {
    const parsed = JSON.parse(String(raw || "{}"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? /** @type {Record<string, unknown>} */ (parsed)
      : null;
  } catch {
    return null; // invalid JSON is treated as an empty/malformed body
  }
}

/**
 * True when a passphrase meets the enrollment policy: 20-256 chars, no whitespace, at least three
 * of lowercase/uppercase/digit/symbol.
 *
 * @param {unknown} passphrase
 * @returns {boolean}
 */
export function strongPass(passphrase) {
  if (typeof passphrase !== "string" || passphrase.length < 20 || passphrase.length > 256) {
    return false;
  }
  if (/\s/.test(passphrase)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(passphrase));
  return classes.length >= 3;
}

/**
 * @param {Record<string, unknown>} body
 * @param {readonly string[]} siteIds
 * @returns {string[] | null}
 */
export function sitesOf(body, siteIds) {
  return parseSites(body.sites, siteIds);
}

/**
 * @param {unknown} err
 * @returns {string}
 */
export function errorCode(err) {
  if (err && typeof err === "object" && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return "UNKNOWN";
}
