/**
 * Gate HTTP server: auth, route gates and the route handlers (PLAN §4/I2, §5.5).
 *
 * Purpose: one loopback HTTP server whose entire routing surface comes from `routes.mjs`.
 * Handlers are thin: they validate request shapes, call the engine `Session`, the vault
 * helpers or the credential scope, and return a plain `{status, body}` result.
 *
 * Invariants this module protects:
 * - unknown tokens get the documented `404 not found` text response; both role comparisons run
 *   before the answer (no timing oracle in `tokens.mjs`);
 * - the route table is the only source of role/state/method decisions;
 * - every response is `cache-control: no-store`;
 * - request bodies are capped at 20 KB; invalid JSON is `{}` (documented wire format);
 * - errors become typed JSON — a stack trace never reaches the wire;
 * - typed text, cookie values, header values and request bodies are never logged.
 */

import fs from "node:fs";
import http from "node:http";

import { LockedError, serializeError } from "../errors.mjs";
import { fpHash } from "../vault/profile.mjs";
import { applyConnectionLimits } from "./connection-limits.mjs";
import { credentialHandlers } from "./credential-access.mjs";
import { queryless } from "./engine/types.mjs";
import { pointerFrom } from "./engine/wheel.mjs";
import { evaluateNavigation } from "./guard.mjs";
import { handleRequest } from "./http.mjs";
import { pageTitle, probeInPage, tapAt } from "./page.mjs";
import { createRouteTable } from "./routes.mjs";
import { agentOpen, markDone, markLogin, markPair, statusPayload } from "./state.mjs";

/**
 * @typedef {import("./state.mjs").GateState} GateState
 * @typedef {import("./engine/types.mjs").Session} Session
 * @typedef {import("./tokens.mjs").GateSecrets} GateSecrets
 * @typedef {import("./frames.mjs").FrameSource} FrameSource
 * @typedef {import("./timers.mjs").Timers} Timers
 * @typedef {import("./credential-access.mjs").CredentialAccess} CredentialAccess
 */

/**
 * Everything a route handler may use. Built once by `startGate`.
 *
 * @typedef {object} GateRuntime
 * @property {GateState} state
 * @property {import("../config.mjs").Config} config
 * @property {import("../sites/registry.mjs").Registry} registry
 * @property {import("../logger.mjs").Logger} logger
 * @property {GateSecrets} secrets
 * @property {() => number} now
 * @property {FrameSource} frames
 * @property {Timers} timers
 * @property {string} vaultFile
 * @property {readonly string[]} bootSites
 * @property {string} startSite
 * @property {(reason: string) => Promise<void>} shutdown
 * @property {() => Promise<boolean>} saveVault
 * @property {(body: Record<string, unknown>, kind: "passphrase" | "vaultkey") => Promise<boolean>} unlock
 * @property {() => CredentialAccess | null} credentials
 * @property {() => import("./guard.mjs").GuardPolicy} policy
 */

/**
 * Result a route handler returns to the HTTP layer.
 *
 * @typedef {object} HandlerResult
 * @property {number} status
 * @property {unknown} [body]
 * @property {string} [type]
 * @property {Record<string, string>} [headers]
 * @property {(() => Promise<void>)} [after] Runs after the response is flushed.
 */

/** @typedef {(runtime: GateRuntime, body: Record<string, unknown>, query: URLSearchParams, role?: "phone" | "agent") => Promise<HandlerResult>} RouteHandler */

/** @param {number} status @param {string} error @returns {HandlerResult} */
function failure(status, error) {
  return { status, body: { error } };
}

/** @returns {HandlerResult} */
function success() {
  return { status: 200, body: { ok: 1 } };
}

/**
 * @param {GateRuntime} runtime
 * @returns {Session}
 * @throws {LockedError} When no browser exists yet.
 */
function sessionOf(runtime) {
  if (!runtime.state.session) throw new LockedError("gate: no browser while locked");
  return runtime.state.session;
}

/** @param {GateRuntime} runtime @returns {boolean} */
function pageAllowed(runtime) {
  const session = runtime.state.session;
  if (!session) return false;
  return evaluateNavigation(runtime.policy(), { url: session.currentUrl(), isMainFrame: true })
    .allow;
}

/** @param {unknown} error @returns {string} */
function firstLine(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0].slice(0, 200);
}

/**
 * @param {GateRuntime} runtime
 * @returns {string}
 */
function currentHost(runtime) {
  const session = runtime.state.session;
  if (!session) return "";
  try {
    return new URL(session.currentUrl()).hostname;
  } catch {
    return "";
  }
}

/** @param {GateRuntime} runtime @returns {Promise<HandlerResult>} */
async function handleFrame(runtime) {
  const shot = await runtime.frames.get();
  return {
    status: 200,
    body: shot,
    type: "image/jpeg",
    headers: { "x-vw": "430", "x-vh": "860" },
  };
}

/**
 * Both roles may call `status` in every state, but the agent must not learn which page the
 * owner is on before Done: it could otherwise watch the owner type a password or 2FA code.
 * While the agent gate is closed, `host`/`title` are masked and `taps`/`loggedIn` are
 * masked too (F8): the live tap count can reveal how many digits were entered on an
 * on-screen keypad. The phone role keeps the full status; the JSON shape is unchanged.
 *
 * @param {GateRuntime} runtime
 * @param {Record<string, unknown>} _body
 * @param {URLSearchParams} _query
 * @param {"phone" | "agent"} [role]
 * @returns {Promise<HandlerResult>}
 */
async function handleStatus(runtime, _body, _query, role = "phone") {
  const hidden = role === "agent" && !agentOpen(runtime.state);
  const session = runtime.state.session;
  const title = hidden || !session ? "" : await pageTitle(session);
  const payload = statusPayload(
    runtime.state,
    {
      host: hidden ? "" : currentHost(runtime),
      title,
      fp: fpHash(runtime.state.fingerprint),
      vault: fs.existsSync(runtime.vaultFile),
      captured: 0,
    },
    { maskActivity: hidden },
  );
  return { status: 200, body: payload };
}

/** @param {GateRuntime} runtime @returns {Promise<HandlerResult>} */
async function handleSnap(runtime) {
  const shot = await sessionOf(runtime).screenshot();
  return { status: 200, body: shot, type: "image/jpeg" };
}

/** @param {GateRuntime} runtime @returns {Promise<HandlerResult>} */
async function handleText(runtime) {
  const session = sessionOf(runtime);
  const text = String(await session.text()).slice(0, 8000);
  return { status: 200, body: { url: queryless(session.currentUrl()), text } };
}

/** @param {GateRuntime} runtime @returns {Promise<HandlerResult>} */
async function handleProbe(runtime) {
  return { status: 200, body: await probeInPage(sessionOf(runtime)) };
}

/**
 * @param {GateRuntime} runtime
 * @param {Record<string, unknown>} body
 * @returns {Promise<HandlerResult>}
 */
async function handleNav(runtime, body) {
  const url = String(body.url ?? "");
  if (!evaluateNavigation(runtime.policy(), { url, isMainFrame: true }).allow) {
    return failure(400, "host not allowed");
  }
  const session = sessionOf(runtime);
  await session.goto(url).catch((error) => {
    runtime.logger.debug("navigation failed", { error: serializeError(error) });
  });
  return { status: 200, body: { ok: 1, url: queryless(session.currentUrl()) } };
}

/**
 * @param {GateRuntime} runtime
 * @param {Record<string, unknown>} body
 * @returns {Promise<HandlerResult>}
 */
async function handleGoto(runtime, body) {
  const site = typeof body.site === "string" ? body.site : "";
  if (!runtime.bootSites.includes(site) || !runtime.state.selected.includes(site)) {
    return failure(400, "site");
  }
  const url = runtime.registry.loginUrl(site);
  if (!evaluateNavigation(runtime.policy(), { url, isMainFrame: true }).allow) {
    return failure(400, "site");
  }
  const session = sessionOf(runtime);
  await session.goto(url).catch((error) => {
    runtime.logger.debug("site navigation failed", { error: serializeError(error) });
  });
  runtime.frames.invalidate();
  return success();
}

/**
 * Run one phone input against the page, then drop the cached frame: the picture the phone asks for
 * next must show the result, not the screenshot taken before the input.
 *
 * @param {GateRuntime} runtime
 * @param {(session: Session) => Promise<void>} action
 * @returns {Promise<HandlerResult>}
 */
async function changesPage(runtime, action) {
  try {
    await action(sessionOf(runtime));
  } finally {
    runtime.frames.invalidate();
  }
  return success();
}

/** @param {GateRuntime} runtime @param {Record<string, unknown>} body @returns {Promise<HandlerResult>} */
async function handleTap(runtime, body) {
  sessionOf(runtime); // a locked gate answers before the tap is counted
  runtime.state.taps += 1;
  return changesPage(runtime, (session) => tapAt(session, Number(body.x), Number(body.y)));
}

/** @param {GateRuntime} runtime @param {Record<string, unknown>} body @returns {Promise<HandlerResult>} */
async function handleType(runtime, body) {
  const text = String(body.text ?? "").slice(0, 200);
  // never echo or log the text
  return changesPage(runtime, async (session) => {
    if (text) await session.type(text, { delay: 15 });
    if (body.enter) await session.press("Enter");
  });
}

/** @param {GateRuntime} runtime @param {Record<string, unknown>} body @returns {Promise<HandlerResult>} */
async function handleKey(runtime, body) {
  return changesPage(runtime, (session) => session.press(String(body.key ?? "")));
}

/** @param {GateRuntime} runtime @param {Record<string, unknown>} body @returns {Promise<HandlerResult>} */
async function handleScroll(runtime, body) {
  return changesPage(runtime, (session) =>
    session.scroll(0, Number(body.dy) || 0, pointerFrom(body)),
  );
}

/** @param {GateRuntime} runtime @returns {Promise<HandlerResult>} */
async function handleBack(runtime) {
  return changesPage(runtime, (session) => session.back());
}

/** @param {GateRuntime} runtime @param {Record<string, unknown>} body @returns {Promise<HandlerResult>} */
async function handleClick(runtime, body) {
  const text = String(body.text ?? "");
  const selector = String(body.selector ?? "");
  if (!text && !selector) return failure(400, "text or selector");
  if (!pageAllowed(runtime)) return failure(400, "page host not allowed");
  const session = sessionOf(runtime);
  runtime.logger.info("agent click", { target: text ? "text" : "selector" });
  try {
    await session.click(text || selector, {
      text: text !== "",
      exact: body.exact === true,
      nth: Number(body.nth) || 0,
      timeout: 8000,
    });
  } catch (error) {
    return { status: 200, body: { ok: 0, error: firstLine(error) } };
  }
  return { status: 200, body: { ok: 1, url: queryless(session.currentUrl()) } };
}

/** @param {GateRuntime} runtime @param {Record<string, unknown>} body @returns {Promise<HandlerResult>} */
async function handleInsert(runtime, body) {
  const text = String(body.text ?? "");
  if (!text || text.length > 6000) return failure(400, "text");
  if (!pageAllowed(runtime)) return failure(400, "page host not allowed");
  const session = sessionOf(runtime);
  runtime.logger.info("agent insert", { chars: text.length });
  try {
    await session.type(text, {
      selector: typeof body.selector === "string" ? body.selector : undefined,
      nth: Number(body.nth) || 0,
      clear: body.clear === true,
      delay: 4,
    });
  } catch (error) {
    return { status: 200, body: { ok: 0, error: firstLine(error) } };
  }
  return success(); // never echo the text back
}

/** @param {GateRuntime} runtime @returns {Promise<HandlerResult>} */
async function handlePair(runtime) {
  if (runtime.state.doneOnce || runtime.state.unlocking || runtime.state.phase !== "locked") {
    return failure(403, "pairing closed");
  }
  markPair(runtime.state);
  runtime.frames.clear();
  runtime.logger.info("new pairing: agent routes locked");
  return success();
}

/** @param {GateRuntime} runtime @param {Record<string, unknown>} body @returns {Promise<HandlerResult>} */
async function handleUnlock(runtime, body) {
  return (await runtime.unlock(body, "passphrase")) ? success() : failure(403, "no");
}

/** @param {GateRuntime} runtime @param {Record<string, unknown>} body @returns {Promise<HandlerResult>} */
async function handleUnlockVaultKey(runtime, body) {
  return (await runtime.unlock(body, "vaultkey")) ? success() : failure(403, "no");
}

/** @param {GateRuntime} runtime @returns {Promise<HandlerResult>} */
async function handleDone(runtime) {
  if (runtime.state.phase !== "unlocked") return failure(403, "locked");
  await runtime.saveVault();
  markDone(runtime.state, runtime.now());
  runtime.logger.info("user marked logged-in");
  return success();
}

/** @param {GateRuntime} runtime @returns {Promise<HandlerResult>} */
async function handleLogin(runtime) {
  if (runtime.state.phase !== "unlocked") return failure(403, "locked");
  markLogin(runtime.state);
  runtime.logger.info("manual login: agent routes locked");
  return success();
}

/** @param {GateRuntime} runtime @param {string} reason @returns {HandlerResult} */
function shutdownAfter(runtime, reason) {
  return { status: 200, body: { ok: 1 }, after: () => runtime.shutdown(reason) };
}

/** @type {Record<string, RouteHandler>} */
const coreHandlers = {
  frame: handleFrame,
  status: handleStatus,
  snap: handleSnap,
  text: handleText,
  probe: handleProbe,
  nav: handleNav,
  close: (runtime) => Promise.resolve(shutdownAfter(runtime, "close requested")),
  click: handleClick,
  insert: handleInsert,
  tap: handleTap,
  type: handleType,
  key: handleKey,
  scroll: handleScroll,
  back: handleBack,
  goto: handleGoto,
  done: handleDone,
  login: handleLogin,
  pair: handlePair,
  unlock: handleUnlock,
  "unlock-vaultkey": handleUnlockVaultKey,
  lock: (runtime) => Promise.resolve(shutdownAfter(runtime, "lock requested")),
};

/**
 * Build the HTTP server and its runtime route table.
 *
 * @param {GateRuntime} runtime
 * @param {number} [connectionTimeoutMs] Injected connection timeout (tests only).
 * @returns {{ server: import("node:http").Server, table: readonly import("./routes.mjs").GateRoute[] }}
 */
export function createGateServer(runtime, connectionTimeoutMs) {
  const handlers = { ...coreHandlers, ...credentialHandlers };
  const table = createRouteTable(handlers, runtime.config.agent);
  const server = http.createServer((request, response) => {
    void handleRequest(runtime, table, request, response);
  });
  applyConnectionLimits(server, connectionTimeoutMs);
  return { server, table };
}
