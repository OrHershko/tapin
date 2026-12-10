/**
 * Credential-scoped agent access and the in-memory request log (PLAN §4/I9, §5.4, §5.5).
 *
 * Purpose: implement the `cookies`, `storage`, `reqlog` and `fetch` routes behind
 * `agent.unsafeCredentialAccess`, always scoped to ONE site exactly like legacy `devscope`.
 *
 * Invariants this module protects:
 * - one scope per unlock window: `startSite` when selected, else the first selected site;
 * - cookie/origin/URL filters use the site registry families, so sibling sites of the same
 *   window and third-party/IdP hosts are never readable;
 * - the request log lives in memory only, is capped at 300 entries, never touches disk and is
 *   emptied at shutdown; entries carry metadata (URL without query, header NAMES, body KEYS),
 *   never header or body values;
 * - `fetch` replays from inside the page with the page's own credentials and caps the
 *   response body at 20 KB.
 */

import { LockedError } from "../errors.mjs";
import { replayInPage, storageInPage } from "./page.mjs";

/** Maximum reqlog entries kept in memory. */
export const MAX_REQLOG_ENTRIES = 300;

/**
 * @typedef {import("../sites/registry.mjs").Registry} Registry
 * @typedef {import("./engine/types.mjs").Session} Session
 * @typedef {import("./engine/types.mjs").RequestInfo} RequestInfo
 */

/**
 * @typedef {object} RequestLogEntry
 * @property {string} at ISO timestamp.
 * @property {string} url URL with query and fragment removed.
 * @property {string[]} queryKeys Query-parameter names only.
 * @property {string} method
 * @property {string} resourceType
 * @property {string[]} headerNames
 * @property {string[] | null} bodyKeys JSON body keys only.
 */

/**
 * @typedef {object} CredentialAccess
 * @property {boolean} enabled
 * @property {string | null} agentSite
 * @property {(domain: unknown) => boolean} cookieAllowed
 * @property {(url: unknown) => boolean} urlAllowed
 * @property {(options?: { n?: string | null, grep?: string | null }) => RequestLogEntry[]} query
 * @property {number} size
 * @property {() => void} clear Unsubscribe and drop every entry.
 */

/**
 * @param {object} options
 * @param {Registry} options.registry
 * @param {readonly string[]} options.selected
 * @param {string} options.startSite
 * @param {Session | null} options.session
 * @param {boolean} options.enabled
 * @param {() => number} options.now
 * @param {(() => boolean)} [options.shouldRecord] Gate on the agent being open (Done/restored)
 * @returns {CredentialAccess}
 */
export function createCredentialAccess(options) {
  const agentSite = options.selected.includes(options.startSite)
    ? options.startSite
    : (options.selected[0] ?? null);
  /** @type {RequestLogEntry[]} */
  const entries = [];
  /** @type {(() => void) | null} */
  let unsubscribe = null;
  const shouldRecord = options.shouldRecord ?? (() => true);
  if (options.enabled && options.session) {
    unsubscribe = options.session.onRequest((request) => {
      if (!shouldRecord() || !urlAllowed(request.url)) return;
      entries.push({
        at: new Date(options.now()).toISOString(),
        url: request.url,
        queryKeys: [...request.queryKeys],
        method: request.method,
        resourceType: request.resourceType,
        headerNames: [...request.headerNames],
        bodyKeys: request.bodyKeys ? [...request.bodyKeys] : null,
      });
      if (entries.length > MAX_REQLOG_ENTRIES) entries.shift();
    });
  }

  /** @param {unknown} url @returns {boolean} */
  function urlAllowed(url) {
    return agentSite !== null && options.registry.siteOfOrigin(url) === agentSite;
  }

  /** @param {unknown} domain @returns {boolean} */
  function cookieAllowed(domain) {
    return agentSite !== null && options.registry.siteOfCookieDomain(domain) === agentSite;
  }

  return {
    enabled: options.enabled,
    agentSite,
    cookieAllowed,
    urlAllowed,
    query(request = {}) {
      const requested = Number(request.n ?? 50);
      const limit = Number.isFinite(requested)
        ? Math.min(MAX_REQLOG_ENTRIES, Math.max(1, requested))
        : 50;
      const grep = String(request.grep ?? "").toLowerCase();
      return entries
        .filter((entry) => !grep || entry.url.toLowerCase().includes(grep))
        .slice(-limit);
    },
    get size() {
      return entries.length;
    },
    clear() {
      if (unsubscribe) unsubscribe();
      unsubscribe = null;
      entries.length = 0;
    },
  };
}

/**
 * @param {import("./server.mjs").GateRuntime} runtime
 * @returns {CredentialAccess}
 */
function scopeOf(runtime) {
  const scope = runtime.credentials();
  if (!scope) throw new LockedError("gate: credential access is not active");
  return scope;
}

/**
 * @param {import("./server.mjs").GateRuntime} runtime
 * @returns {Session}
 */
function sessionOf(runtime) {
  if (!runtime.state.session) throw new LockedError("gate: no browser while locked");
  return runtime.state.session;
}

/**
 * @param {unknown} headers
 * @returns {Record<string, string>}
 */
function headerRecord(headers) {
  if (headers === null || typeof headers !== "object" || Array.isArray(headers)) return {};
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, value] of Object.entries(headers)) out[key] = String(value);
  return out;
}

/**
 * @param {unknown} body
 * @returns {string | undefined}
 */
function requestBody(body) {
  if (body === undefined || body === null) return undefined;
  return typeof body === "string" ? body : JSON.stringify(body);
}

/**
 * Handlers for the four unsafeCredentialAccess routes. Registered only when the flag is on.
 *
 * @type {Record<string, import("./server.mjs").RouteHandler>}
 */
export const credentialHandlers = {
  async cookies(runtime) {
    const scope = scopeOf(runtime);
    const all = await sessionOf(runtime).cookies();
    return { status: 200, body: all.filter((cookie) => scope.cookieAllowed(cookie.domain)) };
  },
  async storage(runtime) {
    const scope = scopeOf(runtime);
    const storage = await storageInPage(sessionOf(runtime));
    if (!scope.urlAllowed(storage.origin)) {
      return { status: 400, body: { error: "host not allowed" } };
    }
    return { status: 200, body: storage };
  },
  async reqlog(runtime, _body, query) {
    const scope = scopeOf(runtime);
    return {
      status: 200,
      body: scope.query({ n: query.get("n"), grep: query.get("grep") }),
    };
  },
  async fetch(runtime, body) {
    const scope = scopeOf(runtime);
    const url = String(body.url ?? "");
    if (!scope.urlAllowed(url)) return { status: 400, body: { error: "host not allowed" } };
    const result = await replayInPage(sessionOf(runtime), {
      url,
      method: String(body.method ?? "GET"),
      headers: headerRecord(body.headers),
      body: requestBody(body.body),
    });
    return { status: 200, body: result };
  },
};
