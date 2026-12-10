/**
 * Small HTTP helpers shared by the server pipeline and the router.
 *
 * Purpose: keep body limits, POST content checks, denial responses and gate relaying in one place
 * so every route behaves identically.
 *
 * Invariants:
 * - Request bodies are capped at 4096 bytes regardless of Content-Length or chunking; over-limit
 *   answers 413 and closes the connection.
 * - A denial always goes through the security-headers helper.
 * - A relayed gate response copies only `content-type`, `x-vw`, `x-vh`; everything else is
 *   dropped and the mandatory security headers are re-applied by `send`.
 */

import { send, textOut } from "./security-headers.mjs";

/** Maximum accepted request body (legacy value). */
export const MAX_BODY_BYTES = 4096;

/**
 * @param {import("node:http").ServerResponse} res
 * @param {number} status
 * @param {string} [message]
 * @returns {void}
 */
export function deny(res, status, message = "no") {
  textOut(res, status, message);
}

/**
 * @param {import("node:http").ServerResponse} res
 * @param {string} message
 * @returns {void}
 */
export function payloadTooLarge(res, message = "no") {
  send(res, 413, { "content-type": "text/plain; charset=utf-8", connection: "close" }, message);
}

/**
 * Read a request body with a hard byte cap. Resolves null when a response was already sent.
 *
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @returns {Promise<string | null>}
 */
export function readBody(req, res) {
  return new Promise((resolve) => {
    const declared = req.headers["content-length"];
    if (typeof declared === "string") {
      if (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES) {
        payloadTooLarge(res);
        req.resume();
        resolve(null);
        return;
      }
    }
    let done = false;
    let size = 0;
    /** @type {Buffer[]} */
    const chunks = [];
    req.on("data", (chunk) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > MAX_BODY_BYTES) {
        done = true;
        payloadTooLarge(res);
        req.resume();
        resolve(null);
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", () => {
      if (done) return;
      done = true;
      resolve(null);
    });
  });
}

/**
 * Check the POST requirements: exact `Origin` (https always, http only in local mode) and a JSON
 * content type. Returns the status to answer with, or null when the request may proceed.
 *
 * @param {import("node:http").IncomingMessage} req
 * @param {"none" | "tailscale-serve"} remoteMode
 * @returns {403 | 415 | null}
 */
export function postCheckStatus(req, remoteMode) {
  const host = String(req.headers.host || "").toLowerCase();
  const origin = String(req.headers.origin || "");
  const allowed = [`https://${host}`];
  if (remoteMode === "none") allowed.push(`http://${host}`);
  if (!allowed.includes(origin)) return 403;
  if (!/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) return 415;
  return null;
}

/**
 * Relay a gate response, whitelisting headers.
 *
 * @param {import("node:http").ServerResponse} res
 * @param {import("./proxy.mjs").GateResponse} upstream
 * @returns {void}
 */
export function relay(res, upstream) {
  /** @type {Record<string, string>} */
  const headers = {};
  const type = upstream.headers["content-type"];
  if (typeof type === "string" && type.length <= 100) headers["content-type"] = type;
  for (const name of ["x-vw", "x-vh"]) {
    const value = upstream.headers[name];
    if (typeof value === "string" && /^\d{1,6}$/.test(value)) headers[name] = value;
  }
  send(res, upstream.status, headers, upstream.body);
}

/**
 * @param {unknown} err
 * @returns {string}
 */
export function errorCode(err) {
  if (err && typeof err === "object" && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return "UNKNOWN";
}
