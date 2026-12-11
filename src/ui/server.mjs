/**
 * The phone HTTP server: request hardening and the connection-level bounds.
 *
 * Purpose: enforce the pre-routing checks (Host allow-list, Sec-Fetch-Site, URL shape and length)
 * and hand the request to the router. Every response the router writes carries the mandatory
 * security headers via `http-helpers.mjs`.
 *
 * Invariants this module protects (PLAN §4/I1):
 * - Host allow-list first (case-insensitive, port-aware, DNS-rebinding safe), then the legacy
 *   `Sec-Fetch-Site` check; neither can be skipped by any route.
 * - Request-targets are origin-form only, at most 2048 chars, with encoded separators and NUL
 *   rejected before routing.
 * - Header count, header size, headers timeout, request timeout and keep-alive are bounded
 *   (slowloris / header-flood resistance).
 * - Binds 127.0.0.1 only (the caller does the listen).
 */

import http from "node:http";

import { hostAllowed } from "./boot.mjs";
import { deny, errorCode } from "./http-helpers.mjs";
import { createRouter } from "./router.mjs";

/** Maximum accepted request-target length. */
export const MAX_URL_LENGTH = 2048;
/** Header count / size / slowloris bounds. */
export const MAX_HEADERS = 100;
export const MAX_HEADER_BYTES = 16 * 1024;
export const HEADERS_TIMEOUT_MS = 10000;
export const REQUEST_TIMEOUT_MS = 20000;
export const KEEP_ALIVE_TIMEOUT_MS = 5000;
/**
 * Idle-socket reaper. On Node 24 `headersTimeout`/`requestTimeout` do not close a connection
 * whose first request never completes; `server.setTimeout` is the reliable knob. Bounded
 * `maxConnections` caps how many sockets one process can park at once.
 */
export const SOCKET_TIMEOUT_MS = 30000;
export const MAX_CONNECTIONS = 64;

export { MAX_BODY_BYTES } from "./http-helpers.mjs";
export {
  LOCAL_GET_ROUTES,
  LOCAL_POST_ROUTES,
  PROXY_GET_ROUTES,
  PROXY_POST_ROUTES,
} from "./router.mjs";

const ENCODED_SEPARATOR = /%2f|%5c|%00/i;

/**
 * @typedef {object} PageAsset
 * @property {string} type
 * @property {string | Buffer} body
 */

/**
 * @typedef {object} PageModule
 * @property {(options: { locale: string, siteLabels: Record<string, string>, doneRedirect: string | null, nonce: string }) => string} renderPage
 * @property {Map<string, PageAsset>} assets
 */

/**
 * @typedef {object} UiServerOptions
 * @property {import("./boot.mjs").UiBoot} boot
 * @property {import("./pairing.mjs").PairingManager} pairing
 * @property {import("./session.mjs").SessionStore} sessions
 * @property {import("./vault-gate.mjs").VaultContext} vault
 * @property {import("./proxy.mjs").GateClient} gate
 * @property {() => Promise<PageModule>} page
 * @property {(size: number) => Buffer} rng
 * @property {(count: number) => void} [onPaired] Called after each successful pairing.
 * @property {import("../logger.mjs").Logger} logger
 * @property {() => number} listenPort
 * @property {{ socketTimeoutMs?: number, maxConnections?: number }} [limits] Test overrides.
 */

/**
 * Validate the request-target and return the parsed URL, or answer and return null.
 *
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @returns {URL | null}
 */
function parseTarget(req, res) {
  const target = req.url;
  if (typeof target !== "string" || !target.startsWith("/")) {
    deny(res, 400);
    return null;
  }
  if (target.startsWith("//")) {
    // A protocol-relative target would otherwise be parsed as a different host.
    deny(res, 404);
    return null;
  }
  if (target.length > MAX_URL_LENGTH) {
    deny(res, 414);
    return null;
  }
  let url;
  try {
    url = new URL(target, "http://ui.invalid");
  } catch {
    deny(res, 400);
    return null;
  }
  if (ENCODED_SEPARATOR.test(url.pathname) || url.pathname.includes("\\")) {
    deny(res, 404);
    return null;
  }
  return url;
}

/**
 * Apply the connection bounds to a server (kept separate so tests can assert them).
 *
 * @param {import("node:http").Server} server
 * @param {{ socketTimeoutMs?: number, maxConnections?: number }} [limits] Test overrides.
 * @returns {import("node:http").Server}
 */
export function configureLimits(server, limits = {}) {
  server.maxHeadersCount = MAX_HEADERS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.setTimeout(limits.socketTimeoutMs ?? SOCKET_TIMEOUT_MS);
  server.maxConnections = limits.maxConnections ?? MAX_CONNECTIONS;
  return server;
}

/**
 * @param {UiServerOptions} options
 * @returns {import("node:http").Server}
 */
export function createUiServer(options) {
  const router = createRouter(options);

  /**
   * @param {import("node:http").IncomingMessage} req
   * @param {import("node:http").ServerResponse} res
   * @returns {Promise<void>}
   */
  async function handle(req, res) {
    try {
      if (!hostAllowed(req.headers.host, options.boot.uiHosts, options.listenPort())) {
        options.logger.info("request host refused");
        return deny(res, 421);
      }
      const fetchSite = req.headers["sec-fetch-site"];
      if (fetchSite !== undefined && fetchSite !== "same-origin" && fetchSite !== "none") {
        return deny(res, 403);
      }
      const url = parseTarget(req, res);
      if (url === null) return;
      await router(req, res, url);
    } catch (err) {
      options.logger.error("request failed", { code: errorCode(err) });
      if (!res.headersSent) deny(res, 500, "error");
      else res.destroy();
    }
  }

  return configureLimits(
    http.createServer({ maxHeaderSize: MAX_HEADER_BYTES }, (req, res) => {
      void handle(req, res);
    }),
    options.limits,
  );
}
