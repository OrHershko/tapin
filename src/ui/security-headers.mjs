/**
 * Security headers applied to every UI-server response.
 *
 * Purpose: one place defines the response header set so no route, proxy relay or error path can
 * accidentally answer without them. PLAN §4/I1 requires CSP + `X-Content-Type-Options: nosniff`
 * on the phone page; the stricter set below also forbids caching and referrer leakage for every
 * JSON/blob answer.
 *
 * Invariants this module protects:
 * - Every response goes through `send`/`jsonOut`/`textOut`; the required headers are merged last,
 *   so a caller-supplied header object can never remove or weaken them.
 * - The CSP is the exact policy the phone page is built for (no inline script/style, no external
 *   origins); the server never serves an asset from outside the page module's map.
 */

/**
 * CSP for the phone page and every other answer. The page (W1j) is built against exactly this
 * policy: external script/style assets, inline SVG, same-origin fetch only.
 */
export const CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; " +
  "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

/** Headers that must be present on every response. Frozen so a route cannot mutate the source. */
export const SECURITY_HEADERS = Object.freeze({
  "content-security-policy": CONTENT_SECURITY_POLICY,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
});

/**
 * @typedef {Record<string, string | string[]>} ResponseHeaders
 */

/**
 * Merge caller headers with the mandatory security set (mandatory wins).
 *
 * @param {ResponseHeaders} [headers]
 * @returns {ResponseHeaders}
 */
export function withSecurityHeaders(headers = {}) {
  return { ...headers, ...SECURITY_HEADERS };
}

/**
 * Write one response with the mandatory headers.
 *
 * @param {import("node:http").ServerResponse} res
 * @param {number} status
 * @param {ResponseHeaders} [headers]
 * @param {string | Buffer} [body]
 * @returns {void}
 */
export function send(res, status, headers = {}, body = "") {
  if (res.headersSent) return;
  const out = withSecurityHeaders(headers);
  if (!out["content-type"]) out["content-type"] = "text/plain; charset=utf-8";
  res.writeHead(status, out);
  res.end(body);
}

/**
 * JSON response with `application/json; charset=utf-8`.
 *
 * @param {import("node:http").ServerResponse} res
 * @param {number} status
 * @param {unknown} value
 * @returns {void}
 */
export function jsonOut(res, status, value) {
  send(res, status, { "content-type": "application/json; charset=utf-8" }, JSON.stringify(value));
}

/**
 * Plain-text or HTML response.
 *
 * @param {import("node:http").ServerResponse} res
 * @param {number} status
 * @param {string} body
 * @param {string} [type]
 * @returns {void}
 */
export function textOut(res, status, body, type = "text/plain; charset=utf-8") {
  send(res, status, { "content-type": type }, body);
}
