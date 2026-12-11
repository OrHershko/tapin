/**
 * Profile payload shape, fingerprint identity, and save-time merge.
 *
 * Purpose: the vault stores ONE browser profile (`profile.vault`, site tag "profile") holding
 * cookies, per-origin localStorage and the stable browser fingerprint. This module contains the
 * pure functions that decide which cookie/origin belongs to which site and how a freshly saved
 * browser state is merged into the decrypted profile.
 *
 * Invariants this module protects (PLAN §4/I6):
 * - Save is a MERGE, never an overwrite. Cookies of unselected sites and origins of selected
 *   sites that the window never visited (Playwright lists only visited origins) are kept exactly
 *   as they were in `base`.
 * - A listed origin wins even when its localStorage is empty; unknown sites are dropped from both
 *   sides, so IdP/third-party cookies never reach the vault.
 * - Site knowledge is injected: every function that needs families takes a
 *   `Record<string, RegExp[]>` with no default, and `parseSites` takes the valid id list. This
 *   module contains no site names.
 */

import crypto from "node:crypto";

import { normaliseMatchHost } from "../sites/registry.mjs";

/** On-disk name of the encrypted profile. */
export const PROFILE_FILE = "profile.vault";
/** AAD site tag of the profile vault. */
export const PROFILE_SITE_TAG = "profile";

/**
 * A browser cookie as stored in the profile. Only `domain` is required by this module; the rest
 * of the Playwright cookie object is preserved verbatim.
 *
 * @typedef {Record<string, unknown> & { domain: string }} StoredCookie
 */

/**
 * A Playwright storageState origin.
 *
 * @typedef {Record<string, unknown> & {
 *   origin: string,
 *   localStorage?: Array<Record<string, unknown>>
 * }} StoredOrigin
 */

/**
 * Persistent browser identity generated once and stored in the vault.
 *
 * @typedef {Record<string, unknown> & {
 *   navigator: Record<string, unknown> & { userAgent: string, hardwareConcurrency?: number },
 *   screen: Record<string, unknown> & { width?: number, height?: number }
 * }} Fingerprint
 */

/**
 * Merge result: cookies and origins are always present.
 *
 * @typedef {object} MergedProfileState
 * @property {StoredCookie[]} cookies
 * @property {StoredOrigin[]} origins
 * @property {Fingerprint} [fingerprint]
 */

/**
 * @typedef {object} ProfileState
 * @property {StoredCookie[]} [cookies]
 * @property {StoredOrigin[]} [origins]
 * @property {Fingerprint} [fingerprint]
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Shape check only: a Firefox userAgent string and a screen object. Anything else (old vault,
 * tampered value) means the caller should generate a new fingerprint.
 *
 * @param {unknown} fp
 * @returns {fp is Fingerprint}
 */
export function validFingerprint(fp) {
  if (!isRecord(fp)) return false;
  if (!isRecord(fp.navigator) || typeof fp.navigator.userAgent !== "string") return false;
  if (!fp.navigator.userAgent.includes("Firefox")) return false;
  return isRecord(fp.screen);
}

/**
 * First 8 hex of sha256 over the identity fields that exist (userAgent | WxH |
 * hardwareConcurrency). The only fingerprint value ever exposed.
 *
 * @param {unknown} fp
 * @returns {string | null}
 */
export function fpHash(fp) {
  if (!validFingerprint(fp)) return null;
  const parts = [fp.navigator.userAgent];
  if (fp.screen.width !== undefined && fp.screen.height !== undefined) {
    parts.push(`${fp.screen.width}x${fp.screen.height}`);
  }
  if (fp.navigator.hardwareConcurrency !== undefined) {
    parts.push(String(fp.navigator.hardwareConcurrency));
  }
  return crypto.createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 8);
}

/**
 * A domain matches when any family regex matches it after the same normalisation the site
 * registry uses: one leading dot ignored, lowercased, exactly one trailing dot (FQDN) ignored.
 *
 * @param {readonly RegExp[]} family
 * @param {unknown} domain
 * @returns {boolean}
 */
export function familyHostOk(family, domain) {
  const host = normaliseMatchHost(String(domain || "").replace(/^\./, ""));
  return family.some((regex) => regex.test(host));
}

/**
 * Site key a cookie domain belongs to, or null (not one of ours).
 *
 * @param {unknown} domain
 * @param {Record<string, RegExp[]>} families Injected site families; no default on purpose.
 * @returns {string | null}
 */
export function siteOfCookie(domain, families) {
  for (const key of Object.keys(families)) {
    if (familyHostOk(families[key], domain)) return key;
  }
  return null;
}

/**
 * Site key of a localStorage origin (https only), or null.
 *
 * @param {unknown} origin
 * @param {Record<string, RegExp[]>} families Injected site families; no default on purpose.
 * @returns {string | null}
 */
export function siteOfOrigin(origin, families) {
  let url;
  try {
    url = new URL(String(origin));
  } catch {
    return null; // unparseable origin: not a site we know
  }
  return url.protocol === "https:" ? siteOfCookie(url.hostname, families) : null;
}

/**
 * Parse `sites` from an unlock request: undefined = all valid ids; else a non-empty list of
 * unique valid ids. Returns null for anything invalid.
 *
 * @param {unknown} s
 * @param {readonly string[]} validIds Site ids known to the registry.
 * @returns {string[] | null}
 */
export function parseSites(s, validIds) {
  if (s === undefined) return [...validIds];
  if (!Array.isArray(s) || s.length === 0 || s.length > validIds.length) return null;
  const ids = /** @type {unknown[]} */ (s);
  if (!ids.every((id) => typeof id === "string" && validIds.includes(id))) return null;
  if (new Set(ids).size !== ids.length) return null;
  return /** @type {string[]} */ (ids);
}

/**
 * @template T
 * @param {readonly T[] | undefined} value
 * @returns {readonly T[]}
 */
function asArray(value) {
  return Array.isArray(value) ? value : [];
}

/**
 * @param {StoredCookie} cookie
 * @param {Set<string>} selected
 * @param {Record<string, RegExp[]>} families
 * @returns {boolean}
 */
function keepBaseCookie(cookie, selected, families) {
  const site = siteOfCookie(cookie.domain, families);
  return site !== null && !selected.has(site);
}

/**
 * @param {StoredCookie} cookie
 * @param {Set<string>} selected
 * @param {Record<string, RegExp[]>} families
 * @returns {boolean}
 */
function takeCurrentCookie(cookie, selected, families) {
  const site = siteOfCookie(cookie.domain, families);
  return site !== null && selected.has(site);
}

/**
 * Keep a base origin when its site is unselected, or when it is selected but the window never
 * visited it (Playwright's storageState only lists visited origins).
 *
 * @param {StoredOrigin} origin
 * @param {Set<string>} selected
 * @param {Set<string>} visited
 * @param {Record<string, RegExp[]>} families
 * @returns {boolean}
 */
function keepBaseOrigin(origin, selected, visited, families) {
  const site = siteOfOrigin(origin.origin, families);
  if (site === null) return false;
  return !selected.has(site) || !visited.has(origin.origin);
}

/**
 * @param {StoredOrigin} origin
 * @param {Set<string>} selected
 * @param {Record<string, RegExp[]>} families
 * @returns {boolean}
 */
function takeCurrentOrigin(origin, selected, families) {
  const site = siteOfOrigin(origin.origin, families);
  return site !== null && selected.has(site);
}

/**
 * Merge a fresh browser state into the decrypted base state.
 *
 * `base` is the state as decrypted at unlock, `current` the browser's storageState, `selected`
 * the site keys of this window, `fingerprint` an optional newly generated identity (the base one
 * is kept when absent). Cookies of selected sites come from `current`; cookies of unselected
 * sites are kept exactly as in `base` (same objects, same order). Origins behave the same except
 * that a selected site's base origin missing from `current` was never visited and is kept. Entries
 * of no known site are dropped from both sides.
 *
 * @param {ProfileState | null | undefined} base
 * @param {ProfileState | null | undefined} current
 * @param {readonly string[]} selected
 * @param {Fingerprint | null | undefined} fingerprint
 * @param {Record<string, RegExp[]>} families Injected site families; no default on purpose.
 * @returns {MergedProfileState}
 */
export function mergeProfileState(base, current, selected, fingerprint, families) {
  const sel = new Set(selected);
  const cookies = asArray(base?.cookies)
    .filter((cookie) => cookie && keepBaseCookie(cookie, sel, families))
    .concat(
      asArray(current?.cookies)
        .filter((cookie) => cookie && takeCurrentCookie(cookie, sel, families))
        .map((cookie) => cookie),
    );
  const currentOrigins = asArray(current?.origins);
  const visited = new Set(
    currentOrigins.filter((o) => o && typeof o.origin === "string").map((o) => o.origin),
  );
  const origins = asArray(base?.origins)
    .filter((origin) => origin && keepBaseOrigin(origin, sel, visited, families))
    .concat(
      currentOrigins
        .filter((origin) => origin && takeCurrentOrigin(origin, sel, families))
        .map((origin) => origin),
    );
  const fp = fingerprint || base?.fingerprint;
  if (!fp) return { cookies: [...cookies], origins: [...origins] };
  return { cookies: [...cookies], origins: [...origins], fingerprint: fp };
}
