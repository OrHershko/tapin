/**
 * Route dispatch for the phone UI server.
 *
 * Purpose: map the request path to exactly one handler and enforce the route allow-list. The
 * server passes every request through the Host/Sec-Fetch/URL checks first.
 *
 * Invariants this module protects (PLAN §4/I1):
 * - Only `frame status` (GET) and `tap type key scroll goto back done login lock` (POST) are
 *   proxied to the gate; unknown paths are 404 and known paths with a wrong method are 405.
 * - Local vault routes and static page assets require the session cookie; `/open` is the only
 *   cookie-less route (and answers `{open, until}` only).
 * - `/finish` never emits a hard-coded scheme: it redirects to the validated configured
 *   `doneRedirect` or serves a neutral close-the-window page.
 */

import { handleEnrollGet, handleEnrollPost } from "./enroll.mjs";
import { deny, errorCode, postCheckStatus, readBody, relay } from "./http-helpers.mjs";
import {
  handleMode,
  handlePasskeyAdd,
  handlePasskeyRemove,
  handlePasskeyUnlock,
} from "./passkey-routes.mjs";
import { jsonOut, send, textOut } from "./security-headers.mjs";
import { sessionCookie } from "./session.mjs";
import { handleUnlock } from "./vault-gate.mjs";

/** Routes proxied to the gate with the phone token. */
export const PROXY_GET_ROUTES = Object.freeze(["frame", "status"]);
export const PROXY_POST_ROUTES = Object.freeze([
  "tap",
  "type",
  "key",
  "scroll",
  "goto",
  "back",
  "done",
  "login",
  "lock",
]);
/** Routes handled locally by the vault gate. */
export const LOCAL_GET_ROUTES = Object.freeze(["mode", "enroll"]);
export const LOCAL_POST_ROUTES = Object.freeze([
  "unlock",
  "enroll",
  "passkey-add",
  "passkey-unlock",
  "passkey-remove",
]);

const ALL_ROUTES = new Set([
  ...PROXY_GET_ROUTES,
  ...PROXY_POST_ROUTES,
  ...LOCAL_GET_ROUTES,
  ...LOCAL_POST_ROUTES,
  "open",
  "finish",
]);

/** Neutral `/finish` answer when no `doneRedirect` is configured. */
const FINISH_HTML =
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1">' +
  "<title>Done</title></head><body><p>You can close this window.</p></body></html>";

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
 * @typedef {object} RouterOptions
 * @property {import("./boot.mjs").UiBoot} boot
 * @property {import("./pairing.mjs").PairingManager} pairing
 * @property {import("./session.mjs").SessionStore} sessions
 * @property {import("./vault-gate.mjs").VaultContext} vault
 * @property {import("./proxy.mjs").GateClient} gate
 * @property {() => Promise<import("./server.mjs").PageModule>} page
 * @property {(size: number) => Buffer} rng
 * @property {(count: number) => void} [onPaired] Called after each successful pairing.
 * @property {import("../logger.mjs").Logger} logger
 */

/**
 * @param {unknown} value
 * @returns {string | null}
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

/**
 * @param {RouterOptions} opts
 * @param {import("node:http").ServerResponse} res
 * @returns {Promise<void>}
 */
async function servePage(opts, res) {
  try {
    const module = await opts.page();
    if (typeof module.renderPage !== "function") throw new Error("page module has no renderPage");
    const nonce = opts.rng(16).toString("base64");
    const html = module.renderPage({
      locale: opts.boot.config.locale,
      siteLabels: opts.boot.siteLabels,
      doneRedirect: opts.boot.config.doneRedirect,
      nonce,
    });
    if (typeof html !== "string" || html.length === 0) throw new Error("page render failed");
    textOut(res, 200, html, "text/html; charset=utf-8");
  } catch (err) {
    opts.logger.error("page render failed", { code: errorCode(err) });
    textOut(res, 500, "page unavailable");
  }
}

/**
 * @param {RouterOptions} opts
 * @param {import("node:http").ServerResponse} res
 * @param {string} pathname
 * @returns {Promise<void>}
 */
async function serveAsset(opts, res, pathname) {
  try {
    const module = await opts.page();
    const asset = module.assets instanceof Map ? module.assets.get(pathname) : undefined;
    if (!asset || typeof asset.type !== "string") return deny(res, 404);
    const body = asset.body;
    if (typeof body !== "string" && !Buffer.isBuffer(body)) return deny(res, 404);
    send(res, 200, { "content-type": asset.type }, body);
  } catch (err) {
    opts.logger.error("page asset failed", { code: errorCode(err) });
    textOut(res, 500, "page unavailable");
  }
}

/**
 * @param {RouterOptions} opts
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {string} candidate
 * @returns {Promise<void>}
 */
async function pair(opts, req, res, candidate) {
  if (opts.sessions.matches(req)) {
    send(res, 302, { location: "/" }, "");
    return;
  }
  const reserved = opts.pairing.reserve(candidate);
  if (!reserved.ok) {
    opts.logger.info("pairing refused", { reason: reserved.reason });
    return deny(res, 403, "pair link expired or already used");
  }
  /** @type {boolean} */
  let ok;
  try {
    ok = await opts.gate.pair();
  } catch {
    opts.pairing.rollback();
    return deny(res, 502, "upstream");
  }
  if (!ok || opts.pairing.getState().pairingClosed) {
    opts.pairing.rollback();
    return deny(res, 403, "pair link expired or already used");
  }
  const value = opts.pairing.commit();
  const pairedCount = opts.pairing.getState().pairedCount;
  if (opts.onPaired) opts.onPaired(pairedCount);
  opts.logger.info("paired", { pairedCount });
  send(res, 302, { location: "/", "set-cookie": sessionCookie(value) }, "");
}

/**
 * @param {RouterOptions} opts
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {URL} url
 * @returns {Promise<void>}
 */
async function root(opts, req, res, url) {
  if (req.method !== "GET") return deny(res, 405);
  const candidate = url.searchParams.get("k");
  if (candidate !== null) return pair(opts, req, res, candidate);
  if (!opts.sessions.matches(req)) return deny(res, 403, "pair link required");
  return servePage(opts, res);
}

/**
 * @param {RouterOptions} opts
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @returns {Promise<void>}
 */
async function openRoute(opts, req, res) {
  if (req.method !== "GET") return deny(res, 405);
  /** @type {Record<string, unknown> | null} */
  const status = await opts.gate.status();
  const open = status !== null && status.state === "unlocked";
  const until = open && typeof status.expiresAt === "string" ? status.expiresAt : null;
  jsonOut(res, 200, { open, until });
}

/**
 * @param {RouterOptions} opts
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @returns {void}
 */
function finishRoute(opts, req, res) {
  if (req.method !== "GET") return deny(res, 405);
  const target = safeRedirect(opts.boot.config.doneRedirect);
  if (target) return send(res, 302, { location: target }, "");
  return textOut(res, 200, FINISH_HTML, "text/html; charset=utf-8");
}

/**
 * @param {RouterOptions} opts
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {string} pathname
 * @returns {Promise<void>}
 */
async function assetRoute(opts, req, res, pathname) {
  if (req.method !== "GET") return deny(res, 405);
  if (!opts.sessions.matches(req)) return deny(res, 403);
  return serveAsset(opts, res, pathname);
}

/**
 * @param {RouterOptions} opts
 * @param {string} route
 * @param {string} body
 * @param {string} hostHeader
 * @returns {Promise<import("./vault-gate.mjs").GateResult>}
 */
function runLocalPost(opts, route, body, hostHeader) {
  if (route === "enroll") return handleEnrollPost(opts.vault, body);
  if (route === "unlock") return handleUnlock(opts.vault, body);
  if (route === "passkey-add") return handlePasskeyAdd(opts.vault, body, hostHeader);
  if (route === "passkey-unlock") return handlePasskeyUnlock(opts.vault, body);
  return handlePasskeyRemove(opts.vault, body);
}

/**
 * @param {RouterOptions} opts
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {string} route
 * @returns {Promise<void>}
 */
async function postRoute(opts, req, res, route) {
  const bad = postCheckStatus(req, opts.boot.config.remote.mode);
  if (bad !== null) return deny(res, bad);
  const body = await readBody(req, res);
  if (body === null) return;
  if (LOCAL_POST_ROUTES.includes(route)) {
    const result = await runLocalPost(opts, route, body, String(req.headers.host || ""));
    jsonOut(res, result.status, result.json);
    if (result.burn) opts.vault.burnNow();
    return;
  }
  try {
    const upstream = await opts.gate.post(route, body);
    relay(res, upstream);
    if (route === "done" && upstream.status === 200) {
      opts.pairing.closeForDone();
      opts.logger.info("pairing closed after done");
    }
  } catch (err) {
    opts.logger.warn("proxy post failed", { route, code: errorCode(err) });
    textOut(res, 502, "upstream");
  }
}

/**
 * @param {RouterOptions} opts
 * @param {import("node:http").ServerResponse} res
 * @param {string} route
 * @returns {Promise<void>}
 */
async function getProxyRoute(opts, res, route) {
  try {
    const upstream = await opts.gate.get(route, route === "frame" ? 12000 : 5000);
    relay(res, upstream);
  } catch (err) {
    opts.logger.warn("proxy get failed", { route, code: errorCode(err) });
    textOut(res, 502, "upstream");
  }
}

/**
 * @param {RouterOptions} opts
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {string} name
 * @returns {Promise<void>}
 */
async function authenticatedRoute(opts, req, res, name) {
  const method = req.method || "";
  if (method === "GET" && LOCAL_GET_ROUTES.includes(name)) {
    const result = name === "mode" ? handleMode(opts.vault) : handleEnrollGet(opts.vault);
    return jsonOut(res, result.status, result.json);
  }
  if (method === "GET" && PROXY_GET_ROUTES.includes(name)) {
    return getProxyRoute(opts, res, name);
  }
  if (method === "POST" && (LOCAL_POST_ROUTES.includes(name) || PROXY_POST_ROUTES.includes(name))) {
    return postRoute(opts, req, res, name);
  }
  return deny(res, 405);
}

/**
 * Build the router function.
 *
 * @param {RouterOptions} opts
 * @returns {(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, url: URL) => Promise<void>}
 */
export function createRouter(opts) {
  return async function route(req, res, url) {
    const pathname = url.pathname;
    if (pathname === "/") return root(opts, req, res, url);
    if (pathname === "/assets" || pathname.startsWith("/assets/")) {
      return assetRoute(opts, req, res, pathname);
    }
    if (pathname.indexOf("/", 1) !== -1) return deny(res, 404);
    const name = pathname.slice(1);
    if (name.length === 0 || !ALL_ROUTES.has(name)) return deny(res, 404);
    if (name === "open") return openRoute(opts, req, res);
    if (!opts.sessions.matches(req)) return deny(res, 403);
    if (name === "finish") return finishRoute(opts, req, res);
    return authenticatedRoute(opts, req, res, name);
  };
}
