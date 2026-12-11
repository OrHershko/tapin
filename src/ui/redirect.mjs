/**
 * `doneRedirect` allow-list shared by the `/finish` route and the phone-page renderer.
 *
 * Purpose: defence in depth for a value that is validated when the config loads (and therefore
 * should already be safe). Both the server redirect and the client-side navigation run the same
 * check, so a config object that bypassed `loadConfig` (a test, an embedding caller) still
 * cannot smuggle an executable URL into the page or a `Location` header.
 *
 * Invariants this module protects:
 * - Only absolute URLs of at most 2048 characters, without userinfo and without an executable,
 *   browser-internal or plain-text scheme, are accepted; everything else returns null.
 * - The original string is returned unchanged (callers escape it for their own output context).
 */

/** Protocols that must never be used as a `doneRedirect` target. */
const FORBIDDEN_SCHEMES = new Set([
  "javascript:",
  "data:",
  "file:",
  "http:",
  "blob:",
  "vbscript:",
  "about:",
  "chrome:",
  "chrome-extension:",
  "edge:",
  "brave:",
  "view-source:",
  "ftp:",
  "ftps:",
  "ws:",
  "wss:",
  "mailto:",
  "tel:",
  "sms:",
  "intent:",
]);

/**
 * @param {unknown} value
 * @returns {string | null} The value when it is a safe redirect target, null otherwise.
 */
export function safeRedirect(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username !== "" || url.password !== "") return null;
  if (FORBIDDEN_SCHEMES.has(url.protocol.toLowerCase())) return null;
  return value;
}
