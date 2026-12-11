import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createFakeAgent } from "./fake-agent.mjs";
import { makeStack, spawnCli, waitLine } from "../cli/cli-harness.mjs";

/**
 * Stdio harness over a REAL spawned `node src/cli/index.mjs mcp --home <home>`:
 * initialize -> notifications/initialized -> ping -> tools/list -> tools/call round trip,
 * malformed input, unknown method, stdin close (clean exit 0).
 */

/**
 * @param {string} home
 */
function startServer(home) {
  const handle = spawnCli(["mcp", "--home", home]);
  return handle;
}

/**
 * @param {import("../cli/cli-harness.mjs").CliHandle} handle
 * @param {Record<string, unknown>} msg
 */
function send(handle, msg) {
  handle.write(`${JSON.stringify(msg)}\n`);
}

test("spawned `tapin mcp`: full initialize -> tools/list -> tools/call round trip", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home } = await makeStack(t, agent);
  const handle = startServer(home);
  t.after(() => handle.end());

  send(handle, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "t", version: "0" },
    },
  });
  const init = await waitLine(handle, (l) => l.id === 1);
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.equal(init.result.serverInfo.name, "tapin");
  assert.match(init.result.serverInfo.version, /^\d+\.\d+\.\d+/);

  send(handle, { jsonrpc: "2.0", method: "notifications/initialized" });
  send(handle, { jsonrpc: "2.0", id: 2, method: "ping" });
  send(handle, { jsonrpc: "2.0", id: 3, method: "tools/list" });
  send(handle, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "tapin_status", arguments: {} },
  });

  assert.deepEqual((await waitLine(handle, (l) => l.id === 2)).result, {});
  const list = await waitLine(handle, (l) => l.id === 3);
  assert.equal(list.result.tools.length, 8);
  const status = await waitLine(handle, (l) => l.id === 4);
  assert.equal(status.result.isError, undefined);
  const parsed = JSON.parse(status.result.content[0].text);
  assert.equal(parsed.state, "locked");
  assert.ok(!JSON.stringify(status.result).includes(agent.token));

  await new Promise((r) => setTimeout(r, 100));
  assert.equal(handle.lines.length, 4, "the notification got no response (ids 1,2,3,4 answered)");

  handle.end();
  const { code } = await handle.exited;
  assert.equal(code, 0);
});

test("spawned `tapin mcp`: tools/call NEEDS_HUMAN while locked, image after done", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home } = await makeStack(t, agent);
  const handle = startServer(home);
  t.after(() => handle.end());

  // locked snapshot -> NEEDS_HUMAN (isError absent), then unlock+done and call again
  send(handle, {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "tapin_snapshot", arguments: {} },
  });
  const snap = await waitLine(handle, (l) => l.id === 5);
  assert.ok(snap.result.content[0].text.startsWith("NEEDS_HUMAN:"));
  assert.equal(snap.result.isError, undefined);

  agent.unlock();
  agent.done();
  send(handle, {
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "tapin_snapshot", arguments: {} },
  });
  const img = await waitLine(handle, (l) => l.id === 6);
  assert.equal(img.result.content[0].type, "image");
  assert.equal(img.result.content[0].mimeType, "image/jpeg");
  assert.ok(/^[A-Za-z0-9+/]+={0,2}$/.test(img.result.content[0].data));
});

test("spawned `tapin mcp`: malformed input -> -32700, unknown method -> -32601, bad args -> -32602, stdin close -> exit 0", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home } = await makeStack(t, agent);
  const handle = startServer(home);

  handle.write("this is not json\n");
  send(handle, { jsonrpc: "2.0", id: 8, method: "no/such/method" });
  send(handle, {
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: { name: "tapin_navigate", arguments: { url: 42 } },
  });

  const parseErr = await waitLine(handle, (l) => l.error && l.error.code === -32700);
  assert.equal(parseErr.id, null);
  const unknown = await waitLine(handle, (l) => l.id === 8);
  assert.equal(unknown.error.code, -32601);
  const badArgs = await waitLine(handle, (l) => l.id === 9);
  assert.equal(badArgs.error.code, -32602);
  assert.ok(JSON.stringify(badArgs.error.data).includes("$.url"));

  handle.end();
  const { code } = await handle.exited;
  assert.equal(code, 0, "stdin close must exit cleanly with 0");
  // stdout carried protocol messages only: every collected line parsed as JSON-RPC
  assert.ok(handle.lines.every((l) => l.jsonrpc === "2.0"));
});

test("spawned `tapin mcp` without a stack: tools answer NO_STACK as isError result, exit 0 on close", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-mcp-empty-"));
  const handle = startServer(home);
  send(handle, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18" },
  });
  const init = await waitLine(handle, (l) => l.id === 1);
  assert.equal(init.result.protocolVersion, "2025-06-18");
  send(handle, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "tapin_status", arguments: {} },
  });
  const res = await waitLine(handle, (l) => l.id === 2);
  assert.equal(res.result.isError, true);
  assert.ok(res.result.content[0].text.includes("ERROR[NO_STACK]"));
  handle.end();
  const { code } = await handle.exited;
  assert.equal(code, 0);
});
