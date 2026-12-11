/**
 * Site registry (PLAN §5.2): the in-memory, validated view of `sites/*.json`.
 *
 * Invariants this module protects:
 * - Core code contains NO site names: everything host-related comes from the registry, so a new
 *   site is a data file, never a code change.
 * - `loadSitesDir` is atomic: it reads and validates every `*.json` file (non-recursive, sorted)
 *   before any registry exists; a duplicate id, invalid JSON or invalid site aborts the whole
 *   load with a ConfigError naming the file and the reason.
 * - Legacy attribution semantics are reproduced exactly (legacy/remote_vault.mjs): a cookie
 *   domain matches a family after stripping ONE leading dot, lowercasing and stripping ONE
 *   trailing dot (the FQDN spelling), the first matching site wins, and an origin counts only
 *   when its protocol is https.
 * - Every array/object a method returns is frozen.
 */

import fs from "node:fs";
import path from "node:path";

import { ConfigError, UsageError } from "../errors.mjs";
import { validateSite } from "./schema.mjs";

/** @typedef {import("./schema.mjs").Site} Site */

/**
 * Public per-site summary returned by `list()`.
 * @typedef {object} SiteSummary
 * @property {string} id @property {string} label @property {string} loginUrl
 */

/**
 * The registry API (PLAN §5.2). All returned arrays/objects are frozen.
 * @typedef {object} Registry
 * @property {() => readonly SiteSummary[]} list Frozen summaries of all sites, in load order.
 * @property {(id: string) => Site} get Full frozen Site; unknown id -> UsageError listing known ids.
 * @property {(id: string) => string} loginUrl Login URL of a site.
 * @property {(ids?: string[]) => readonly RegExp[]} hostRegexes Flat frozen list of the sites' host
 *   regexes (all sites when `ids` is undefined); the legacy `ACTIVE_HOSTS` shape.
 * @property {(ids?: string[]) => Readonly<Record<string, readonly RegExp[]>>} familyRegexes Per-id
 *   family regexes: the `Record<id, RegExp[]>` shape the vault expects (legacy `SITE_FAMILY`).
 * @property {(ids?: string[]) => readonly RegExp[]} ssoHosts Flat frozen list of SSO host regexes.
 * @property {(domain: unknown) => string | null} siteOfCookieDomain Site id a cookie domain
 *   belongs to (one leading dot and one trailing dot ignored, lowercased), or null.
 * @property {(origin: unknown) => string | null} siteOfOrigin Site id of an https origin, or null.
 * @property {(csv?: string) => readonly string[]} parseSiteIds Comma-separated ids -> frozen id
 *   array; undefined -> all ids; unknown/duplicate/empty id -> UsageError listing known ids.
 */

/** @param {unknown} e @returns {string} */
function errText(e) {
  if (e && typeof e === "object" && "code" in e && typeof e.code === "string") return e.code;
  return e instanceof Error ? e.message : String(e);
}

/**
 * Build a registry from site objects (raw parsed JSON or already-validated Sites).
 * @param {unknown[]} sites
 * @returns {Registry}
 * @throws {ConfigError} On an invalid site or a duplicate id.
 */
export function createRegistry(sites) {
  if (!Array.isArray(sites)) {
    throw new ConfigError("createRegistry: sites must be an array of site objects");
  }
  /** @type {Site[]} */
  const ordered = [];
  /** @type {Map<string, Site>} */
  const byId = new Map();
  sites.forEach((raw, index) => {
    const site = validateSite(raw, `site #${index}`);
    if (byId.has(site.id)) {
      throw new ConfigError(`duplicate site id "${site.id}" (site #${index} and an earlier site)`);
    }
    byId.set(site.id, site);
    ordered.push(site);
  });
  return buildApi(ordered);
}

/** @param {Site[]} ordered @returns {Registry} */
function buildApi(ordered) {
  const byId = new Map(ordered.map((s) => [s.id, s]));
  const allIds = Object.freeze(ordered.map((s) => s.id));
  const known = allIds.join(", ") || "(none)";
  const summaries = Object.freeze(
    ordered.map((s) => Object.freeze({ id: s.id, label: s.label, loginUrl: s.loginUrl })),
  );
  /** @type {Registry} */
  const api = {
    list: () => summaries,
    get: (id) => requireId(byId, known, id),
    loginUrl: (id) => requireId(byId, known, id).loginUrl,
    hostRegexes: (ids) =>
      Object.freeze(sitesOf(byId, resolveIds(byId, allIds, known, ids)).flatMap((s) => s.hosts)),
    familyRegexes: (ids) => {
      /** @type {Record<string, readonly RegExp[]>} */
      const out = {};
      for (const site of sitesOf(byId, resolveIds(byId, allIds, known, ids)))
        out[site.id] = site.family;
      return Object.freeze(out);
    },
    ssoHosts: (ids) =>
      Object.freeze(sitesOf(byId, resolveIds(byId, allIds, known, ids)).flatMap((s) => s.ssoHosts)),
    siteOfCookieDomain: (domain) => cookieSite(ordered, domain),
    siteOfOrigin: (origin) => originSite(ordered, origin),
    parseSiteIds: (csv) => parseIds(byId, allIds, known, csv),
  };
  return Object.freeze(api);
}

/** @param {Map<string, Site>} byId @param {string} known @param {unknown} id @returns {Site} */
function requireId(byId, known, id) {
  const site = typeof id === "string" ? byId.get(id) : undefined;
  if (site) return site;
  throw new UsageError(`unknown site id ${JSON.stringify(String(id))}; known ids: ${known}`);
}

/** @param {Map<string, Site>} byId @param {readonly string[]} allIds @param {string} known @param {unknown} ids @returns {readonly string[]} frozen */
function resolveIds(byId, allIds, known, ids) {
  if (ids === undefined) return allIds;
  if (!Array.isArray(ids) || ids.some((x) => typeof x !== "string")) {
    throw new UsageError("ids must be an array of site id strings");
  }
  /** @type {string[]} */
  const out = [];
  for (const id of ids) {
    requireId(byId, known, id);
    if (out.includes(id)) throw new UsageError(`duplicate site id "${id}"; known ids: ${known}`);
    out.push(id);
  }
  return Object.freeze(out);
}

/** @param {Map<string, Site>} byId @param {readonly string[]} ids @returns {Site[]} */
function sitesOf(byId, ids) {
  return ids.map((id) => /** @type {Site} */ (byId.get(id)));
}

/** @param {Site[]} ordered @param {unknown} domain @returns {string | null} */
function cookieSite(ordered, domain) {
  const h = normaliseMatchHost(String(domain ?? "").replace(/^\./, ""));
  for (const site of ordered) if (site.family.some((re) => re.test(h))) return site.id;
  return null;
}

/**
 * Normalise a hostname for matching against site patterns: lowercase and strip exactly one
 * trailing dot (the FQDN spelling of the same DNS name). Two trailing dots, or an empty
 * result, stay as they are and therefore fail every anchored pattern.
 * @param {unknown} host
 * @returns {string}
 */
export function normaliseMatchHost(host) {
  const h = String(host ?? "").toLowerCase();
  return h.endsWith(".") ? h.slice(0, -1) : h;
}

/** @param {Site[]} ordered @param {unknown} origin @returns {string | null} */
function originSite(ordered, origin) {
  let u;
  try {
    u = new URL(String(origin ?? ""));
  } catch {
    return null;
  }
  return u.protocol === "https:" ? cookieSite(ordered, u.hostname) : null;
}

/** @param {Map<string, Site>} byId @param {readonly string[]} allIds @param {string} known @param {unknown} csv @returns {readonly string[]} frozen */
function parseIds(byId, allIds, known, csv) {
  if (csv === undefined) return allIds;
  if (typeof csv !== "string") {
    throw new UsageError(`parseSiteIds: expected a comma-separated id string, got ${typeof csv}`);
  }
  const parts = csv.split(",").map((p) => p.trim());
  if (parts.some((p) => p === "")) {
    throw new UsageError(
      `parseSiteIds: empty site id in ${JSON.stringify(csv)}; known ids: ${known}`,
    );
  }
  return resolveIds(byId, allIds, known, parts);
}

/**
 * Load every `*.json` in `dir` (non-recursive, sorted by file name) into a registry.
 * Never partially loads: any failure aborts with a ConfigError naming the file and reason.
 * @param {string} dir
 * @returns {Registry}
 * @throws {ConfigError} On an unreadable dir, invalid JSON, an invalid site or a duplicate id.
 */
export function loadSitesDir(dir) {
  if (typeof dir !== "string" || dir === "") {
    throw new ConfigError("loadSitesDir: dir must be a non-empty path string");
  }
  /** @type {import("node:fs").Dirent[]} */
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    throw new ConfigError(
      `loadSitesDir: cannot read sites dir ${JSON.stringify(dir)}: ${errText(e)}`,
      {
        cause: e,
      },
    );
  }
  const names = entries
    .filter((e) => e.isFile() && e.name.endsWith(".json"))
    .map((e) => e.name)
    .sort();
  /** @type {Site[]} */
  const sites = [];
  /** @type {Map<string, string>} */
  const idToFile = new Map();
  for (const name of names) {
    let text;
    try {
      text = fs.readFileSync(path.join(dir, name), "utf8");
    } catch (e) {
      throw new ConfigError(`${name}: cannot read file: ${errText(e)}`, { cause: e });
    }
    let obj;
    try {
      obj = JSON.parse(text);
    } catch (e) {
      throw new ConfigError(`${name}: invalid JSON: ${errText(e)}`, { cause: e });
    }
    // validateSite throws ConfigError with `where = name`, so the message already names the file
    const site = validateSite(obj, name);
    const first = idToFile.get(site.id);
    if (first !== undefined) {
      throw new ConfigError(
        `${name}: duplicate site id "${site.id}" (already loaded from ${first})`,
      );
    }
    idToFile.set(site.id, name);
    sites.push(site);
  }
  return createRegistry(sites);
}
