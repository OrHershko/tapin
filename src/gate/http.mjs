/**
 * HTTP plumbing for the gate server: JSON bodies, response writing, error mapping and the
 * request pipeline that applies the route table (PLAN §4/I2, §5.5).
 *
 * Invariants this module protects:
 * - every response is `cache-control: no-store`; images keep `image/jpeg`;
 * - request bodies are capped at 20 KB and invalid JSON behaves like an empty body;
 * - a typed error maps to the documented status/body; an unexpected error maps to
 *   `500 {"error":"<message, max 120 chars>"}` and never a stack trace;
 * - the token answer happens before any route work; `tokens.mjs` also compares both roles.
 */

import { GuardError, LockedError, serializeError } from "../errors.mjs";
import { agentOpen, wireState } from "./state.mjs";
import { decideGate } from "./routes.mjs";
import { resolveRole } from "./tokens.mjs";

/**
 * @typedef {import("./server.mjs").GateRuntime} GateRuntime
 * @typedef {import("./server.mjs").HandlerResult} HandlerResult
 * @typedef {import("./routes.mjs").GateRoute} GateRoute
 */

/**
 * @param {import("node:http").ServerResponse} response
 * @param {HandlerResult} result
 * @returns {Promise<void>}
 */
export function sendResult(response, result) {
  return new Promise((resolve) => {
    /** @type {Record<string, string>} */
    const headers = { "cache-control": "no-store", ...(result.headers ?? {}) };
    if (result.type === "image/jpeg" && Buffer.isBuffer(result.body)) {
      headers["content-type"] = "image/jpeg";
      response.writeHead(result.status, headers);
      response.end(result.body, resolve);
      return;
    }
    const plain = result.type === "text/plain";
    headers["content-type"] = plain
      ? "text/plain; charset=utf-8"
      : "application/json; charset=utf-8";
    response.writeHead(result.status, headers);
    const text = plain ? String(result.body ?? "") : JSON.stringify(result.body ?? null);
    response.end(text, resolve);
  });
}

/**
 * @param {import("node:http").ServerResponse} response
 * @param {number} status
 * @param {unknown} body
 * @returns {Promise<void>}
 */
export function sendJson(response, status, body) {
  return sendResult(response, { status, body });
}

/**
 * @param {import("node:http").IncomingMessage} request
 * @param {number} [limit]
 * @returns {Promise<Record<string, unknown> | null>} null = body too large.
 */
export function readJson(request, limit = 20000) {
  return new Promise((resolve) => {
    let text = "";
    let over = false;
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      if (over) return;
      text += chunk;
      if (text.length > limit) {
        over = true;
        resolve(null);
      }
    });
    request.on("end", () => {
      if (over) return;
      try {
        const parsed = /** @type {unknown} */ (JSON.parse(text || "{}"));
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          resolve({});
          return;
        }
        resolve(/** @type {Record<string, unknown>} */ (parsed));
      } catch {
        // The wire format treats invalid JSON as an empty body, not an error.
        resolve({});
      }
    });
    request.on("error", () => {
      if (!over) resolve(null);
    });
  });
}

/**
 * @param {unknown} error
 * @returns {{ status: number, body: { error: string } }}
 */
function errorResult(error) {
  if (error instanceof LockedError) return { status: 403, body: { error: "locked" } };
  if (error instanceof GuardError) return { status: 400, body: { error: "host not allowed" } };
  const message = error instanceof Error ? error.message : String(error);
  return { status: 500, body: { error: message.slice(0, 120) } };
}

/**
 * @param {import("node:http").IncomingMessage} request
 * @returns {{ url: URL, token: string, name: string, method: string }}
 */
function requestTarget(request) {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const parts = url.pathname.split("/").filter(Boolean);
  return {
    url,
    token: parts[0] ?? "",
    name: parts[1] ?? "",
    method: (request.method ?? "GET").toUpperCase(),
  };
}

/**
 * @param {GateRuntime} runtime
 * @param {readonly GateRoute[]} table
 * @param {import("node:http").IncomingMessage} request
 * @param {import("node:http").ServerResponse} response
 * @returns {Promise<void>}
 */
export async function handleRequest(runtime, table, request, response) {
  try {
    const target = requestTarget(request);
    const role = resolveRole(target.token, runtime.secrets);
    if (!role) {
      await sendResult(response, { status: 404, body: "not found", type: "text/plain" });
      return;
    }
    const decision = decideGate(table, {
      name: target.name,
      method: target.method,
      role,
      state: wireState(runtime.state),
      agentOpen: agentOpen(runtime.state),
    });
    if (!decision.ok) {
      await sendJson(response, decision.status, decision.body);
      return;
    }
    if (decision.route.activity) runtime.timers.touch();
    let body = {};
    if (target.method === "POST") {
      const parsed = await readJson(request);
      if (parsed === null) {
        await sendJson(response, 413, { error: "body too large" });
        return;
      }
      body = parsed;
    }
    const result = await decision.route.handler(runtime, body, target.url.searchParams, role);
    await sendResult(response, result);
    if (result.after) await result.after();
  } catch (error) {
    runtime.logger.debug("gate request failed", { error: serializeError(error) });
    if (response.headersSent) {
      response.end();
      return;
    }
    const mapped = errorResult(error);
    await sendJson(response, mapped.status, mapped.body);
  }
}
