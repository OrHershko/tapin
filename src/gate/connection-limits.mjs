/**
 * Gate HTTP connection limits (PLAN §4/I2 server hardening).
 *
 * Invariants this module protects:
 * - an incomplete request line cannot hold a socket open forever (`server.setTimeout` is
 *   required because Node 24's `headersTimeout`/`requestTimeout` do not reap that case);
 * - concurrent loopback connections are bounded;
 * - keep-alive is short enough that idle pollers release their slots.
 */

/** One named place for every gate connection limit. */
export const GATE_CONNECTION_LIMITS = Object.freeze({
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 20_000,
  keepAliveTimeoutMs: 5_000,
  maxConnections: 64,
});

/**
 * Apply the limits to an HTTP server. The timeout is injectable so tests can prove the
 * stalled-connection reap without waiting ten seconds.
 *
 * @param {import("node:http").Server} server
 * @param {number} [headersTimeoutMs]
 * @returns {import("node:http").Server}
 */
export function applyConnectionLimits(
  server,
  headersTimeoutMs = GATE_CONNECTION_LIMITS.headersTimeoutMs,
) {
  server.setTimeout(headersTimeoutMs);
  server.headersTimeout = headersTimeoutMs;
  server.requestTimeout = Math.max(GATE_CONNECTION_LIMITS.requestTimeoutMs, headersTimeoutMs);
  server.keepAliveTimeout = Math.min(GATE_CONNECTION_LIMITS.keepAliveTimeoutMs, headersTimeoutMs);
  server.maxConnections = GATE_CONNECTION_LIMITS.maxConnections;
  return server;
}
