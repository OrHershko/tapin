/**
 * Gate-client connection policy.
 *
 * The gate reaps idle keep-alive sockets after 5 s. A slow scrypt unlock blocks the UI event loop
 * for longer than that, so reusing a pooled socket can fail with ECONNRESET and turn a legitimate
 * unlock into a failed attempt (W8 flake). These tests pin the invariant that the UI client never
 * reuses a socket, without depending on machine load or timing.
 */

import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { createLogger } from "../../src/logger.mjs";
import { createGateClient } from "../../src/ui/proxy.mjs";

const PHONE_TOKEN = "0123456789abcdef0123456789abcdef";
const VAULT_KEY = Buffer.alloc(32, 7);

test("proxy: consecutive gate calls never share a keep-alive socket", async (t) => {
  /** @type {Map<import("node:net").Socket, number>} */
  const connectionIds = new Map();
  /** @type {number[]} */
  const servedOn = [];
  let nextId = 1;
  const server = http.createServer((req, res) => {
    servedOn.push(connectionIds.get(req.socket) ?? 0);
    res.setHeader("content-type", "application/json");
    res.end('{"ok":1}');
  });
  server.on("connection", (socket) => {
    connectionIds.set(socket, nextId);
    nextId += 1;
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  t.after(() => new Promise((resolve) => server.close(() => resolve(undefined))));
  const address = server.address();
  assert.ok(typeof address === "object" && address !== null);
  const client = createGateClient({
    port: address.port,
    phoneToken: PHONE_TOKEN,
    fetch: globalThis.fetch,
    logger: createLogger({ level: "error", sink: () => {} }),
  });

  assert.equal(await client.pair(), true);
  // One event-loop turn lets Node's fetch return the socket to its keep-alive pool. The real
  // unlock has seconds of scrypt here, which is exactly what made the pooled socket stale.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await client.forwardVaultKey(VAULT_KEY, ["alpha"]), true);

  assert.equal(servedOn.length, 2);
  assert.notEqual(servedOn[0], servedOn[1], "the second request reused the pair() socket");
});
