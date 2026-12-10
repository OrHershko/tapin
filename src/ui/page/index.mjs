/**
 * Phone page module (PLAN §5.7): `renderPage` renders the full HTML document and `assets`
 * maps the static asset paths the UI server serves alongside it.
 *
 * Invariants this module protects: the page is rendered from locale files only (unknown
 * locales fall back to `en`; `he*` renders `dir="rtl"`), every interpolated value is
 * HTML-escaped by the template, and the exported surface is exactly the two contract
 * members `renderPage` and `assets` so the UI server (`src/ui/*.mjs`, another task) can
 * dynamic-import this module without surprises.
 */

import fs from "node:fs";

import { assets } from "./assets.mjs";
import { renderTemplate } from "./template.mjs";

/**
 * Input of {@link renderPage} (PLAN §5.7).
 *
 * @typedef {object} PageInput
 * @property {string} locale requested locale tag (e.g. `en`, `he`, `en-US`)
 * @property {Record<string, string>} siteLabels site id -> visible label
 * @property {string | null} doneRedirect optional URL opened by the client after Done
 * @property {string} nonce per-request nonce supplied by the UI server
 */

/**
 * Load and validate one locale file (flat object of string -> string).
 *
 * @param {string} id locale id, file `locales/<id>.json`
 * @returns {Record<string, string>}
 */
function loadLocale(id) {
  const raw = fs.readFileSync(new URL(`./locales/${id}.json`, import.meta.url), "utf8");
  const parsed = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new TypeError(`locale ${id}: top level must be an object`);
  }
  /** @type {Record<string, string>} */
  const dict = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string" || value === "") {
      throw new TypeError(`locale ${id}: value of ${key} must be a non-empty string`);
    }
    dict[key] = value;
  }
  return dict;
}

/** @type {Map<string, Record<string, string>>} available locale dictionaries */
const LOCALES = new Map([
  ["en", loadLocale("en")],
  ["he", loadLocale("he")],
]);

/**
 * Resolve a requested locale tag to an available locale id (`he*` -> `he`, else `en`).
 *
 * @param {string} locale
 * @returns {"en" | "he"}
 */
function resolveLocale(locale) {
  return String(locale).toLowerCase().startsWith("he") ? "he" : "en";
}

/**
 * Validate the site label map (string keys and values only).
 *
 * @param {unknown} siteLabels
 * @returns {Record<string, string>}
 */
function checkSiteLabels(siteLabels) {
  if (typeof siteLabels !== "object" || siteLabels === null || Array.isArray(siteLabels)) {
    throw new TypeError("siteLabels must be an object of string -> string");
  }
  /** @type {Record<string, string>} */
  const out = {};
  for (const [id, label] of Object.entries(siteLabels)) {
    if (typeof id !== "string" || id === "" || typeof label !== "string") {
      throw new TypeError("siteLabels must map non-empty string ids to string labels");
    }
    out[id] = label;
  }
  return out;
}

/**
 * Render the phone page as a full HTML document.
 *
 * @param {PageInput} input
 * @returns {string} HTML document, deterministic for fixed inputs
 */
export function renderPage({ locale, siteLabels, doneRedirect, nonce }) {
  const localeId = resolveLocale(locale);
  const dict = LOCALES.get(localeId);
  if (!dict) throw new TypeError(`locale ${localeId} is not loaded`);
  return renderTemplate({
    localeId,
    dict,
    siteLabels: checkSiteLabels(siteLabels),
    doneRedirect: doneRedirect === null || doneRedirect === undefined ? null : String(doneRedirect),
    nonce: nonce === null || nonce === undefined ? "" : String(nonce),
  });
}

export { assets };
