import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import test from "node:test";

import {
  HEADERS_TIMEOUT_MS,
  KEEP_ALIVE_TIMEOUT_MS,
  MAX_HEADER_BYTES,
  MAX_HEADERS,
  REQUEST_TIMEOUT_MS,
  configureLimits,
} from "../../src/ui/server.mjs";
import { startTestUi } from "./helpers.mjs";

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
  assert.equal(MAX_HEADER_BYTES, 16 * 1024);
  assert.ok(HEADERS_TIMEOUT_MS < REQUEST_TIMEOUT_MS);
  server.close();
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
