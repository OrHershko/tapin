import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import test from "node:test";

import {
  GATE_CONNECTION_LIMITS,
  applyConnectionLimits,
} from "../../src/gate/connection-limits.mjs";
import { startTestGate } from "./support.mjs";

/** @param {number} ms @returns {Promise<string>} */
function wait(ms) {
  return new Promise((resolve) => setTimeout(() => resolve("open"), ms));
}

test("the gate server gets a bounded connection count and sane keep-alive", () => {
  const server = http.createServer();
  applyConnectionLimits(server, 9000);
  assert.equal(server.headersTimeout, 9000);
  assert.equal(server.requestTimeout >= 9000, true);
  assert.equal(server.keepAliveTimeout <= 9000, true);
  assert.equal(server.maxConnections, GATE_CONNECTION_LIMITS.maxConnections);
  assert.equal(GATE_CONNECTION_LIMITS.maxConnections <= 128, true);
  server.close();
});

test("a stalled partial request line is reaped by the gate connection timeout", async (t) => {
  const { gate } = await startTestGate(t, { connectionTimeoutMs: 100 });
  const socket = net.connect(gate.port, "127.0.0.1");
  socket.on("error", () => {}); // the reap may surface as ECONNRESET
  await new Promise((resolve) => socket.once("connect", resolve));
  socket.write("GET /stalled HTTP/1.1\r\nHost: 127.0.0.1\r\n");

  const closed = new Promise((resolve) => socket.once("close", () => resolve("closed")));
  const outcome = await Promise.race([closed, wait(1500)]);
  socket.destroy();
  assert.equal(outcome, "closed", "an incomplete request must not hold a connection open");
});
