/**
 * Static assets of the phone page (PLAN §5.7, §I10).
 *
 * Invariants this module protects: the client script and stylesheet are real files on disk
 * (never interpolated into a template literal), served verbatim under `/assets/*` so the
 * CSP `script-src 'self'` / `style-src 'self'` can allow exactly these two URLs and nothing
 * else. Bodies are read once at module load, so a render can never observe a half-written
 * file and the output stays deterministic.
 */

import fs from "node:fs";

/**
 * One servable asset.
 *
 * @typedef {object} PageAsset
 * @property {string} type MIME type with charset
 * @property {string | Buffer} body raw bytes
 */

/**
 * Read a sibling file as UTF-8 text.
 *
 * @param {string} rel path relative to this module
 * @returns {string}
 */
function readText(rel) {
  return fs.readFileSync(new URL(rel, import.meta.url), "utf8");
}

/** @type {Map<string, PageAsset>} path -> asset, exactly the two files the page references */
export const assets = new Map([
  [
    "/assets/page.js",
    { type: "text/javascript; charset=utf-8", body: readText("./client/page.js") },
  ],
  ["/assets/page.css", { type: "text/css; charset=utf-8", body: readText("./client/page.css") }],
]);
