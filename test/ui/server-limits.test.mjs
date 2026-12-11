import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import test from "node:test";

import {
  HEADERS_TIMEOUT_MS,
  KEEP_ALIVE_TIMEOUT_MS,
  MAX_CONNECTIONS,
  MAX_HEADER_BYTES,
  MAX_HEADERS,
  REQUEST_TIMEOUT_MS,
  SOCKET_TIMEOUT_MS,
  configureLimits,
} from "../../src/ui/server.mjs";
import { request, startTestUi } from "./helpers.mjs";

/**
 * Open one socket, send an incomplete request line and never finish it.
 *
 * @param {number} port
 * @param {string} host
 * @param {number} watchdogMs
 * @returns {Promise<{ refused: boolean, closed: boolean, ms: number }>}
 */
function stall(port, host, watchdogMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.connect(port, "127.0.0.1");
    let refused = false;
    let done = false;
    /** @param {boolean} closed */
    const finish = (closed) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve({ refused, closed, ms: Date.now() - started });
    };
    socket.on("connect", () => socket.write(`GET / HTTP/1.1\r\nHost: ${host}\r\n`)); // no final CRLF
    socket.on("error", () => {
      refused = true; // ECONNRESET is how Node refuses past maxConnections
      finish(true);
    });
    socket.on("close", () => finish(true));
    setTimeout(() => finish(false), watchdogMs).unref();
  });
}

/**
 * Send raw bytes and return everything the server writes before closing.
 *
 * @param {number} port
 * @param {string} text
 * @returns {Promise<string>}
 */
function raw(port, text) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let response = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(text));
    socket.on("data", (chunk) => {
      response += chunk;
    });
    socket.on("end", () => resolve(response));
    socket.on("close", () => resolve(response));
    socket.on("error", reject);
    socket.setTimeout(2000, () => {
      socket.destroy();
      resolve(response);
    });
  });
}

test("limits: the server is configured for header floods and slowloris", () => {
  const server = configureLimits(http.createServer());
  assert.equal(server.maxHeadersCount, MAX_HEADERS);
  assert.equal(server.headersTimeout, HEADERS_TIMEOUT_MS);
  assert.equal(server.requestTimeout, REQUEST_TIMEOUT_MS);
  assert.equal(server.keepAliveTimeout, KEEP_ALIVE_TIMEOUT_MS);
  assert.equal(server.timeout, SOCKET_TIMEOUT_MS);
  assert.equal(server.maxConnections, MAX_CONNECTIONS);
  assert.equal(MAX_HEADER_BYTES, 16 * 1024);
  assert.ok(HEADERS_TIMEOUT_MS < REQUEST_TIMEOUT_MS);
  server.close();
});

test("limits: a socket that never completes its request line is reaped", async (t) => {
  const fx = await startTestUi({ limits: { socketTimeoutMs: 150 } });
  t.after(() => fx.close());
  const outcome = await stall(fx.port, `127.0.0.1:${fx.port}`, 3000);
  assert.equal(outcome.closed, true, "the stalled socket must be closed, not left open");
  assert.ok(outcome.ms < 2500, `stalled socket reaped after ${outcome.ms} ms`);
});

test("limits: connections past maxConnections are refused, the rest are reaped, then service resumes", async (t) => {
  const fx = await startTestUi({ limits: { maxConnections: 3, socketTimeoutMs: 250 } });
  t.after(() => fx.close());
  const host = `127.0.0.1:${fx.port}`;
  const outcomes = await Promise.all(Array.from({ length: 5 }, () => stall(fx.port, host, 4000)));
  assert.equal(
    outcomes.filter((o) => o.closed).length,
    5,
    `all stalled sockets must close: ${JSON.stringify(outcomes)}`,
  );
  assert.ok(
    outcomes.filter((o) => o.refused).length >= 2,
    `connections past maxConnections must be refused: ${JSON.stringify(outcomes)}`,
  );
  const legit = await request(fx.port, "/open");
  assert.equal(legit.status, 200, "a legitimate request must still get through");
});

test("limits: an oversized header block is rejected by the parser", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const response = await raw(
    fx.port,
    `GET / HTTP/1.1\r\nHost: 127.0.0.1:${fx.port}\r\nX-Big: ${"a".repeat(20000)}\r\n\r\n`,
  );
  assert.match(response, /^HTTP\/1\.1 431 /);
});

test("limits: a request without a Host header is refused", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const response = await raw(fx.port, "GET / HTTP/1.0\r\n\r\n");
  assert.match(response, /^HTTP\/1\.1 421 /);
});
