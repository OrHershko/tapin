/**
 * In-test HTTP server that emulates the legacy gate's agent routes (docs/api.md §1-§2),
 * including the vault-mode lock matrix of §2.32:
 *
 *   state L (locked, no browser)     -> agent routes 403 {"error":"locked"} except status/close
 *   state U (unlocked, agent shut)   -> still 403 locked until done (or restored cookies)
 *   state O (agent open after done)  -> 200
 *
 * Not a test file (does not match *.test.mjs); imported by the mcp/cli tests.
 */

import http from "node:http";

/** Minimal fake JPEG (SOI + APP0 marker) — enough to prove the binary path. */
export const FAKE_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
]);

/** Agent routes the fake gate knows (docs/api.md §1: agent role + status). */
const AGENT_ROUTES = new Set([
  "snap",
  "text",
  "probe",
  "nav",
  "click",
  "insert",
  "close",
  "status",
]);

/**
 * @typedef {object} FakePage
 * @property {string} url
 * @property {string} title
 * @property {string} text
 */

/**
 * @typedef {object} FakeState
 * @property {string} state "locked" | "unlocked"
 * @property {boolean} agentGate
 * @property {number} doneCount
 * @property {string | null} doneAt
 * @property {number} taps
 * @property {number} captured
 * @property {FakePage} page
 * @property {boolean} closed
 */

/**
 * @typedef {object} FakeAgentOptions
 * @property {string} [token] Agent token (first path segment), default 36 hex chars.
 * @property {boolean} [legacyLockedMessage] Answer 403 with the legacy-mode message instead of "locked".
 * @property {number} [restoredCookies] Cookies "restored" at unlock (agentGate = count > 0).
 */

/**
 * @typedef {object} FakeCtx
 * @property {string} token
 * @property {FakeState} state
 * @property {Record<string, Record<string, unknown>>} lastBodies
 * @property {string[]} seenPaths
 * @property {boolean} legacyLockedMessage
 * @property {number} restoredCookies
 */

/**
 * @typedef {object} FakeAgent
 * @property {string} token
 * @property {string} url Base URL http://127.0.0.1:<port> (valid after listen()).
 * @property {number} port
 * @property {FakeState} state Live gate state (mutate via the controls below).
 * @property {Record<string, Record<string, unknown>>} lastBodies Last parsed POST body per route.
 * @property {string[]} seenPaths Every request path (to assert the token rides in the path).
 * @property {() => Promise<void>} listen Bind to 127.0.0.1:0.
 * @property {(opts?: { restoredCookies?: number }) => void} unlock Vault-mode unlock.
 * @property {() => void} done Phone "Done" (requires unlocked; bumps doneCount).
 * @property {() => void} login Manual login (re-locks the agent).
 * @property {(patch: Partial<FakePage>) => void} setPage Patch the fake page.
 * @property {() => Promise<void>} close Stop the server.
 */

/**
 * @param {string} url
 * @returns {string} URL without the query string (legacy strips it in responses).
 */
function stripQuery(url) {
  return url.split("?")[0];
}

/**
 * @param {http.IncomingMessage} req
 * @returns {Promise<Record<string, unknown> | null>} Parsed JSON body (null = too large).
 */
function readJson(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 20000) resolve(null);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(raw || "{}"));
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve(null));
  });
}

/**
 * @param {http.ServerResponse} res
 * @param {number} code
 * @param {unknown} body
 * @param {string} [type]
 */
function send(res, code, body, type = "application/json") {
  const payload = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(code, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store" });
  res.end(payload);
}

/**
 * @param {FakeCtx} ctx
 * @returns {boolean} agentOpen() of docs/api.md §1.3 (vault mode).
 */
function agentOpen(ctx) {
  return ctx.state.state === "unlocked" && ctx.state.agentGate;
}

/**
 * @param {FakeCtx} ctx
 * @returns {Record<string, unknown>} The GET /status wire shape (docs/api.md §2.4).
 */
function statusJson(ctx) {
  const open = agentOpen(ctx);
  return {
    host: new URL(ctx.state.page.url).hostname,
    title: ctx.state.page.title.slice(0, 40),
    fp: "deadbeef",
    loggedIn: open,
    captured: ctx.state.captured,
    taps: ctx.state.taps,
    state: ctx.state.state,
    doneCount: ctx.state.doneCount,
    doneAt: ctx.state.doneAt,
    agent: open ? "open" : "locked",
    expiresAt:
      ctx.state.state === "unlocked" ? new Date(Date.now() + 30 * 60_000).toISOString() : null,
    vault: true,
    sites: ["example"],
  };
}

/**
 * @param {FakeCtx} ctx
 * @param {string} route
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
function handleGet(ctx, route, req, res) {
  if (route === "status") return send(res, 200, statusJson(ctx));
  if (route === "snap") return send(res, 200, FAKE_JPEG, "image/jpeg");
  if (route === "text") {
    return send(res, 200, { url: stripQuery(ctx.state.page.url), text: ctx.state.page.text });
  }
  if (route === "probe") return send(res, 200, { active: null, inputs: [] });
  return send(res, 405, { error: "method" });
}

/**
 * @param {FakeCtx} ctx
 * @param {string} route
 * @param {Record<string, unknown>} body
 * @param {http.ServerResponse} res
 */
function handlePost(ctx, route, body, res) {
  if (route === "nav") {
    const url = String(body.url ?? "");
    if (!/^https:\/\/[a-z0-9.-]+/i.test(url)) return send(res, 400, { error: "host not allowed" });
    ctx.state.page.url = url;
    return send(res, 200, { ok: 1, url: stripQuery(url) });
  }
  if (route === "click") {
    if (!body.text && !body.selector) return send(res, 400, { error: "text or selector" });
    return send(res, 200, { ok: 1, url: stripQuery(ctx.state.page.url) });
  }
  if (route === "insert") {
    const text = String(body.text ?? "");
    if (!text || text.length > 6000) return send(res, 400, { error: "text" });
    return send(res, 200, { ok: 1 });
  }
  if (route === "close") {
    ctx.state.closed = true;
    return send(res, 200, { ok: 1 });
  }
  return send(res, 404, { error: "route" });
}

/**
 * Route gates in legacy order (docs/api.md §1.1): token, route set, agent locked gate.
 *
 * @param {FakeCtx} ctx
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @returns {Promise<string | null>} The route when the request may proceed, else null.
 */
async function gate(ctx, req, res) {
  const u = new URL(req.url ?? "/", "http://127.0.0.1");
  const parts = u.pathname.split("/").filter(Boolean);
  ctx.seenPaths.push(u.pathname);
  if (parts[0] !== ctx.token) {
    send(res, 404, "not found", "text/plain");
    return null;
  }
  const route = parts[1] || "";
  if (!AGENT_ROUTES.has(route)) {
    send(res, 404, { error: "route" });
    return null;
  }
  if (route !== "status" && route !== "close" && !agentOpen(ctx)) {
    send(
      res,
      403,
      ctx.legacyLockedMessage
        ? { error: "the user has not pressed done yet" }
        : { error: "locked" },
    );
    return null;
  }
  return route;
}

/**
 * @param {FakeCtx} ctx
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function handleRequest(ctx, req, res) {
  const route = await gate(ctx, req, res);
  if (route === null) return;
  const body = await readJson(req);
  if (body === null) return send(res, 413, { error: "body too large" });
  if (body && typeof body === "object") ctx.lastBodies[route] = body;
  if (req.method === "GET") return handleGet(ctx, route, req, res);
  if (req.method === "POST") return handlePost(ctx, route, body, res);
  return send(res, 405, { error: "method" });
}

/**
 * @param {FakeAgentOptions} [options]
 * @returns {FakeAgent}
 */
export function createFakeAgent(options = {}) {
  /** @type {FakeCtx} */
  const ctx = {
    token: options.token ?? "0123456789abcdef0123456789abcdef01234567",
    state: {
      state: "locked",
      agentGate: false,
      doneCount: 0,
      doneAt: null,
      taps: 0,
      captured: 0,
      page: {
        url: "https://example.test/login",
        title: "Example Login",
        text: "sign in to example",
      },
      closed: false,
    },
    lastBodies: {},
    seenPaths: [],
    legacyLockedMessage: options.legacyLockedMessage ?? false,
    restoredCookies: options.restoredCookies ?? 0,
  };
  let port = 0;
  let baseUrl = "";
  const server = http.createServer((req, res) => {
    handleRequest(ctx, req, res).catch(() => send(res, 500, { error: "boom" }));
  });
  return {
    token: ctx.token,
    get url() {
      return baseUrl;
    },
    get port() {
      return port;
    },
    state: ctx.state,
    lastBodies: ctx.lastBodies,
    seenPaths: ctx.seenPaths,
    async listen() {
      await /** @type {Promise<void>} */ (
        new Promise((resolve) => server.listen({ port: 0, host: "127.0.0.1" }, () => resolve()))
      );
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("fake agent has no port");
      port = address.port;
      baseUrl = `http://127.0.0.1:${port}`;
    },
    ...makeControls(ctx, server),
  };
}

/**
 * @param {FakeCtx} ctx
 * @param {http.Server} server
 */
function makeControls(ctx, server) {
  return {
    /**
     * @param {{ restoredCookies?: number }} [opts]
     */
    unlock(opts = {}) {
      ctx.state.state = "unlocked";
      ctx.state.agentGate = (opts.restoredCookies ?? ctx.restoredCookies) > 0;
    },
    done() {
      if (ctx.state.state !== "unlocked") throw new Error("done requires unlocked");
      ctx.state.agentGate = true;
      ctx.state.doneCount += 1;
      ctx.state.doneAt = new Date().toISOString();
    },
    login() {
      ctx.state.agentGate = false;
    },
    /**
     * @param {Partial<FakePage>} patch
     */
    setPage(patch) {
      Object.assign(ctx.state.page, patch);
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
