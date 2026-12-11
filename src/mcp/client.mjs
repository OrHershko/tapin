/**
 * HTTP client for the gate server's agent routes (wire format: docs/api.md §1-§2).
 *
 * Invariants (PLAN §3, §5.5): base URL must be loopback unless `allowRemote: true`; the agent
 * token rides in the first path segment, is read FRESH on every request via `readToken` and is
 * never logged, never put in an error message and never returned; HTTP 403 {"error":"locked"}
 * (and the earlier-version lock message) maps to `LockedError`, other failures to `TapinError`
 * codes.
 */

import net from "node:net";

import { LockedError, TapinError } from "../errors.mjs";

/**
 * Wire shape of `GET /<token>/status` (docs/api.md §2.4).
 *
 * @typedef {object} AgentStatus
 * @property {string} host
 * @property {string} title
 * @property {string | null} fp
 * @property {boolean} loggedIn
 * @property {number} captured
 * @property {number} taps
 * @property {string} state "locked" | "unlocked"
 * @property {number} doneCount
 * @property {string | null} doneAt
 * @property {string} agent "open" | "locked"
 * @property {string | null} expiresAt
 * @property {boolean} vault
 * @property {string[]} sites
 */

/** @typedef {{ url: string, text: string }} AgentText */
/** @typedef {{ active: Record<string, unknown> | null, inputs: Array<Record<string, unknown>> }} AgentProbe */
/** @typedef {{ ok: number, url?: string }} AgentNavResult */
/** @typedef {{ ok: number, url?: string, error?: string }} AgentClickResult */
/** @typedef {{ ok: number, error?: string }} AgentInsertResult */
/** @typedef {{ ok: number }} AgentOkResult */

/**
 * @typedef {object} AgentClientOptions
 * @property {string} baseUrl Gate base URL, e.g. "http://127.0.0.1:9340".
 * @property {() => string | Promise<string>} [readToken] Called fresh on EVERY request (required at runtime).
 * @property {typeof fetch} [fetch] Injectable fetch (default globalThis.fetch).
 * @property {number} [timeoutMs] Per-request timeout in ms (default 10000).
 * @property {boolean} [allowRemote] Allow a non-loopback base URL (default false).
 */

/**
 * @typedef {object} AgentClient
 * @property {() => Promise<AgentStatus>} status GET status — works in every state.
 * @property {() => Promise<Buffer>} snap GET snap — jpeg bytes.
 * @property {() => Promise<AgentText>} text GET text.
 * @property {() => Promise<AgentProbe>} probe GET probe.
 * @property {(url: string, opts?: { timeoutMs?: number }) => Promise<AgentNavResult>} navigate POST nav.
 * @property {(args: { selector?: string, text?: string, exact?: boolean, nth?: number }) => Promise<AgentClickResult>} click POST click.
 * @property {(args: { text: string, selector?: string, nth?: number, clear?: boolean }) => Promise<AgentInsertResult>} insert POST insert.
 * @property {() => Promise<AgentOkResult>} close POST close — works while locked.
 */

/** Default per-request timeout; nav gets a longer one (page.goto allows 30 s server-side). */
export const DEFAULT_TIMEOUT_MS = 10_000;
/** Timeout for POST nav (the gate's page.goto timeout is 30 s). */
export const NAV_TIMEOUT_MS = 35_000;

/** Stable error codes by HTTP status (docs/api.md §1.2). */
/** @type {Record<number, string>} */
const STATUS_CODES = {
  400: "AGENT_BAD_REQUEST",
  403: "AGENT_FORBIDDEN",
  404: "AGENT_NOT_FOUND",
  405: "AGENT_METHOD_NOT_ALLOWED",
  409: "AGENT_CONFLICT",
  413: "AGENT_BODY_TOO_LARGE",
  500: "AGENT_SERVER_ERROR",
  502: "AGENT_BAD_GATEWAY",
};

/** Locked-gate error bodies: vault mode and the earlier-version message (docs/api.md §1.1 gate 2). */
const LOCKED_MESSAGES = new Set(["locked", "the user has not pressed done yet"]);

/**
 * @param {unknown} err
 * @returns {string}
 */
function errMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * @param {string} text
 * @param {string} token
 * @returns {string} Text with every occurrence of the token replaced (defence in depth).
 */
function withoutToken(text, token) {
  return token.length === 0 ? text : text.split(token).join("[redacted]");
}

/**
 * @param {string} hostname URL hostname (brackets already stripped for IPv6).
 * @returns {boolean}
 */
export function isLoopbackHostname(hostname) {
  // URL.hostname keeps the brackets of IPv6 literals ("[::1]")
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h === "::1") return true;
  const kind = net.isIP(h);
  if (kind === 4) return h.startsWith("127.");
  if (kind === 6) return h === "::1" || h === "0:0:0:0:0:0:0:1";
  return false;
}

/**
 * @param {string} baseUrl
 * @returns {boolean} True for a valid http(s) URL whose host is loopback.
 */
export function isLoopbackBaseUrl(baseUrl) {
  let u;
  try {
    u = new URL(baseUrl);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  return isLoopbackHostname(u.hostname);
}

/**
 * @param {number} status
 * @param {string} bodyText
 * @param {string} route
 * @returns {Error} LockedError for the locked gate, else a TapinError with a stable code.
 */
function httpError(status, bodyText, route) {
  let serverMessage = "";
  try {
    const parsed = JSON.parse(bodyText);
    if (parsed && typeof parsed === "object" && typeof parsed.error === "string") {
      serverMessage = parsed.error;
    }
  } catch {
    serverMessage = bodyText.slice(0, 120);
  }
  if (status === 403 && LOCKED_MESSAGES.has(serverMessage)) {
    return new LockedError(
      "the stack is locked; the owner must unlock it on their phone and press Done",
    );
  }
  const code = STATUS_CODES[status] ?? `AGENT_HTTP_${status}`;
  const suffix = serverMessage ? `: ${serverMessage}` : "";
  return new TapinError(`agent route "${route}" failed with HTTP ${status}${suffix}`, { code });
}

/**
 * @param {number} ms
 * @returns {Error}
 */
function timeoutError(ms) {
  const err = new Error(`agent request timed out after ${ms}ms`);
  err.name = "TimeoutError";
  return err;
}

/**
 * @param {AbortSignal} signal
 * @returns {Promise<never>}
 */
function abortPromise(signal) {
  return new Promise((_, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("aborted"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * @param {Response} res
 * @param {string} route
 * @param {string} token
 * @returns {Promise<unknown>} Parsed JSON body, or raw Buffer for the snap route.
 */
async function handleResponse(res, route, token) {
  if (res.status >= 400) {
    const text = withoutToken(await res.text().catch(() => ""), token);
    throw httpError(res.status, text, route);
  }
  if (route === "snap") return Buffer.from(await res.arrayBuffer());
  const raw = await res.text();
  try {
    return JSON.parse(raw);
  } catch {
    throw new TapinError(`agent route "${route}" returned invalid JSON`, {
      code: "AGENT_BAD_JSON",
    });
  }
}

/**
 * @param {unknown} err
 * @param {string} route
 * @param {string} token
 * @returns {Error}
 */
function mapRequestError(err, route, token) {
  if (err instanceof TapinError || err instanceof LockedError) return err;
  const name = err && typeof err === "object" && "name" in err ? String(err.name) : "";
  if (name === "TimeoutError" || name === "AbortError") {
    return new TapinError(`agent route "${route}" timed out`, {
      code: "AGENT_TIMEOUT",
      cause: errMessage(err),
    });
  }
  const detail = withoutToken(errMessage(err), token);
  return new TapinError(`agent route "${route}" request failed: ${detail}`, {
    code: "AGENT_NETWORK",
    cause: detail,
  });
}

/**
 * Build the per-request plumbing: fresh token per call, timeout race, response/error mapping.
 *
 * @param {object} cfg
 * @param {string} cfg.base Normalised base URL without trailing slash.
 * @param {typeof fetch} cfg.fetchImpl
 * @param {number} cfg.timeoutMs
 * @param {() => string | Promise<string>} cfg.readToken
 * @returns {(route: string, opts?: { method?: string, body?: Record<string, unknown>, timeoutMs?: number }) => Promise<unknown>}
 */
function makeRequester({ base, fetchImpl, timeoutMs, readToken }) {
  /**
   * @returns {Promise<string>}
   */
  async function readFreshToken() {
    let token;
    try {
      token = await readToken();
    } catch (err) {
      throw new TapinError("could not read the agent token file", {
        code: "AGENT_TOKEN_READ",
        cause: errMessage(err),
      });
    }
    if (typeof token !== "string") {
      throw new TapinError("agent token must be a string", { code: "AGENT_TOKEN_EMPTY" });
    }
    const trimmed = token.trim();
    if (trimmed.length === 0) {
      throw new TapinError("agent token is empty", { code: "AGENT_TOKEN_EMPTY" });
    }
    return trimmed;
  }

  return async function request(route, opts = {}) {
    const token = await readFreshToken();
    const url = `${base}/${encodeURIComponent(token)}/${route}`;
    const ms = opts.timeoutMs ?? timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(timeoutError(ms)), ms);
    try {
      const res = await Promise.race([
        fetchImpl(url, {
          method: opts.method ?? "GET",
          signal: controller.signal,
          headers: opts.body === undefined ? undefined : { "content-type": "application/json" },
          body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        }),
        abortPromise(controller.signal),
      ]);
      return await handleResponse(res, route, token);
    } catch (err) {
      throw mapRequestError(err, route, token);
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * @param {(route: string, opts?: { method?: string, body?: Record<string, unknown>, timeoutMs?: number }) => Promise<unknown>} request
 * @returns {AgentClient}
 */
function makeMethods(request) {
  return {
    status: async () => /** @type {AgentStatus} */ (await request("status")),
    snap: async () => /** @type {Buffer} */ (await request("snap")),
    text: async () => /** @type {AgentText} */ (await request("text")),
    probe: async () => /** @type {AgentProbe} */ (await request("probe")),
    navigate: async (url, opts) =>
      /** @type {AgentNavResult} */ (
        await request("nav", {
          method: "POST",
          body: { url },
          timeoutMs: opts?.timeoutMs ?? NAV_TIMEOUT_MS,
        })
      ),
    click: async (args) =>
      /** @type {AgentClickResult} */ (
        await request("click", { method: "POST", body: clickBody(args) })
      ),
    insert: async (args) =>
      /** @type {AgentInsertResult} */ (
        await request("insert", { method: "POST", body: insertBody(args) })
      ),
    close: async () =>
      /** @type {AgentOkResult} */ (await request("close", { method: "POST", body: {} })),
  };
}

/**
 * @param {{ selector?: string, text?: string, exact?: boolean, nth?: number }} args
 * @returns {Record<string, unknown>}
 */
function clickBody(args) {
  return {
    ...(args.selector ? { selector: args.selector } : {}),
    ...(args.text ? { text: args.text } : {}),
    ...(args.exact !== undefined ? { exact: args.exact } : {}),
    ...(args.nth !== undefined ? { nth: args.nth } : {}),
  };
}

/**
 * @param {{ text: string, selector?: string, nth?: number, clear?: boolean }} args
 * @returns {Record<string, unknown>}
 */
function insertBody(args) {
  return {
    text: args.text,
    ...(args.selector ? { selector: args.selector } : {}),
    ...(args.nth !== undefined ? { nth: args.nth } : {}),
    ...(args.clear !== undefined ? { clear: args.clear } : {}),
  };
}

/**
 * @param {string} baseUrl
 * @param {boolean} allowRemote
 * @returns {URL}
 * @throws {TapinError} code INVALID_BASE_URL / NON_LOOPBACK_BASE_URL.
 */
function parseBaseUrl(baseUrl, allowRemote) {
  if (typeof baseUrl !== "string") {
    throw new TapinError("createAgentClient needs a baseUrl string", {
      code: "INVALID_CLIENT_OPTIONS",
    });
  }
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new TapinError("invalid agent base URL", { code: "INVALID_BASE_URL" });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TapinError("agent base URL must be http(s)", { code: "INVALID_BASE_URL" });
  }
  if (!allowRemote && !isLoopbackHostname(parsed.hostname)) {
    throw new TapinError(
      "refusing non-loopback agent base URL (gate binds 127.0.0.1); pass allowRemote: true to override",
      { code: "NON_LOOPBACK_BASE_URL" },
    );
  }
  return parsed;
}

/**
 * Create a client for the agent routes of a running stack.
 *
 * @param {AgentClientOptions} options
 * @returns {AgentClient}
 * @throws {TapinError} code NON_LOOPBACK_BASE_URL / INVALID_BASE_URL on a bad base URL.
 */
export function createAgentClient(options) {
  const {
    baseUrl,
    readToken,
    fetch: fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    allowRemote = false,
  } = options;
  if (typeof readToken !== "function") {
    throw new TapinError("createAgentClient needs a readToken function", {
      code: "INVALID_CLIENT_OPTIONS",
    });
  }
  const base = parseBaseUrl(baseUrl, allowRemote).toString().replace(/\/+$/, "");
  const request = makeRequester({ base, fetchImpl, timeoutMs, readToken });
  return makeMethods(request);
}
