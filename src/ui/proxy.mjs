/**
 * Loopback client for the gate (the UI never accepts a caller-supplied upstream URL).
 *
 * Purpose: forward exactly the phone allow-list plus the vault-gate calls the UI performs itself
 * (`pair`, `unlock-vaultkey`, `status`).
 *
 * Invariants this module protects (PLAN §4/I1, I5, I9):
 * - The upstream is always `127.0.0.1:<gatePort>` and the path is built from the phone token and
 *   a route literal chosen in this repo, never from request input.
 * - Bodies the UI handles locally (passphrase, unwrapped vault key, PRF output, codes) are never
 *   logged, echoed or put in a URL; only the unwrapped vault key travels onward, base64-encoded.
 * - Every call has a timeout; a dead gate maps to a typed `TapinError` the server answers as 502.
 * - Connections are never reused (`Connection: close`): the gate reaps idle keep-alive sockets
 *   after 5 s, and a slow scrypt unlock blocks this event loop for longer than that, so a pooled
 *   socket can be half-closed when the next request is written. Node's fetch then fails with
 *   ECONNRESET and a legitimate vault operation would be lost.
 */

import { TapinError } from "../errors.mjs";

/** Maximum upstream response body accepted (frames dominate; ~ a few hundred KiB each). */
export const MAX_UPSTREAM_BODY = 8 * 1024 * 1024;

/**
 * @typedef {object} GateResponse
 * @property {number} status
 * @property {Record<string, string>} headers
 * @property {Buffer} body
 */

/**
 * @typedef {object} GateClientOptions
 * @property {number} port
 * @property {string} phoneToken
 * @property {typeof globalThis.fetch} fetch
 * @property {import("../logger.mjs").Logger} logger
 */

/**
 * @typedef {object} GateClient
 * @property {() => Promise<boolean>} pair Re-lock the gate's agent routes for a new pairing.
 * @property {() => Promise<Record<string, unknown> | null>} status Gate status JSON, or null.
 * @property {(vaultKey: Buffer, sites: string[]) => Promise<boolean>} forwardVaultKey Forward the unwrapped key.
 * @property {(route: string, timeoutMs?: number) => Promise<GateResponse>} get Proxy one GET route.
 * @property {(route: string, body: string) => Promise<GateResponse>} post Proxy one POST route.
 */

/**
 * @param {unknown} err
 * @returns {string}
 */
function errorCode(err) {
  if (err && typeof err === "object" && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return "UNKNOWN";
}

/**
 * @param {Response} response
 * @returns {Record<string, string>}
 */
function headerRecord(response) {
  /** @type {Record<string, string>} */
  const headers = {};
  response.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  return headers;
}

/**
 * One loopback request. `route` is always a literal from this repo.
 *
 * @param {{ base: string, fetch: typeof globalThis.fetch, logger: import("../logger.mjs").Logger }} client
 * @param {string} route
 * @param {"GET" | "POST"} method
 * @param {string | null} body
 * @param {number} timeoutMs
 * @returns {Promise<GateResponse>}
 */
async function gateRequest(client, route, method, body, timeoutMs) {
  /** @type {Record<string, string>} */
  const headers = { connection: "close" };
  if (body !== null) {
    headers["content-type"] = "application/json";
    headers["content-length"] = String(Buffer.byteLength(body));
  }
  let response;
  try {
    response = await client.fetch(`${client.base}/${route}`, {
      method,
      headers,
      body: body === null ? undefined : body,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "manual",
    });
  } catch (err) {
    client.logger.warn("gate request failed", { route, method });
    throw new TapinError("gate unavailable", { code: "GATE_UNAVAILABLE", cause: err });
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > MAX_UPSTREAM_BODY) {
    throw new TapinError("gate response too large", { code: "GATE_RESPONSE_TOO_LARGE" });
  }
  return { status: response.status, headers: headerRecord(response), body: buffer };
}

/**
 * @param {string} raw
 * @returns {Record<string, unknown> | null}
 */
function parseStatus(raw) {
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? /** @type {Record<string, unknown>} */ (parsed)
      : null;
  } catch {
    return null;
  }
}

/**
 * @param {GateClientOptions} options
 * @returns {GateClient}
 */
export function createGateClient(options) {
  const client = {
    base: `http://127.0.0.1:${options.port}/${encodeURIComponent(options.phoneToken)}`,
    fetch: options.fetch,
    logger: options.logger,
  };
  return {
    async pair() {
      const response = await gateRequest(client, "pair", "POST", "{}", 10000);
      return response.status === 200;
    },
    async status() {
      try {
        const response = await gateRequest(client, "status", "GET", null, 5000);
        if (response.status !== 200 || response.body.length > 16384) return null;
        return parseStatus(response.body.toString("utf8"));
      } catch (err) {
        client.logger.debug("gate status unavailable", { code: errorCode(err) });
        return null;
      }
    },
    async forwardVaultKey(vaultKey, sites) {
      const response = await gateRequest(
        client,
        "unlock-vaultkey",
        "POST",
        JSON.stringify({ vaultKey: vaultKey.toString("base64"), sites }),
        60000,
      );
      return response.status === 200;
    },
    get(route, timeoutMs = 15000) {
      return gateRequest(client, route, "GET", null, timeoutMs);
    },
    post(route, body) {
      return gateRequest(client, route, "POST", body, 15000);
    },
  };
}
