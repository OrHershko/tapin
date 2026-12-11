import assert from "node:assert/strict";
import { mkdtemp, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { TapinError } from "../../src/errors.mjs";
import { createLogger } from "../../src/logger.mjs";
import { createStackContext, startMcpServer } from "../../src/mcp/server.mjs";
import { writeStackFile } from "../../src/run/stack-file.mjs";
import { createFakeAgent } from "./fake-agent.mjs";

const logger = createLogger({ level: "warn", sink: () => {} });

/** In-process tests run under `node --test`, which is not a tapin process; trust the probe. */
const PROBE_DEPS = { isTapinProcess: () => true };

/**
 * @returns {Promise<string>}
 */
async function tmpHome() {
  return mkdtemp(path.join(os.tmpdir(), "tapin-mcp-server-"));
}

/**
 * @param {import("./fake-agent.mjs").FakeAgent} agent
 * @returns {Promise<{ home: string, tokenFile: string }>}
 */
async function setupStack(agent) {
  const home = await tmpHome();
  const tokenFile = path.join(home, "agent.token");
  await writeFile(tokenFile, `${agent.token}\n`, { mode: 0o600 });
  await writeStackFile(home, {
    pid: process.pid,
    agentPort: agent.port,
    agentTokenFile: tokenFile,
    startedAt: new Date().toISOString(),
  });
  return { home, tokenFile };
}

/**
 * In-process stdio harness: PassThrough streams stand in for stdin/stdout.
 *
 * @param {import("../../src/mcp/server.mjs").ToolContext} context
 * @returns {{ lines: Array<Record<string, any>>, done: Promise<void>, input: PassThrough, send: (msg: unknown) => void, sendRaw: (text: string) => void }}
 */
function harness(context) {
  const input = new PassThrough();
  const output = new PassThrough();
  /** @type {Array<Record<string, any>>} */
  const lines = [];
  output.on("data", (chunk) => {
    for (const line of chunk.toString().split("\n")) {
      if (line.trim()) lines.push(JSON.parse(line));
    }
  });
  const done = startMcpServer({ input, output, logger, context });
  return {
    lines,
    done,
    input,
    send: (msg) => input.write(`${JSON.stringify(msg)}\n`),
    sendRaw: (text) => input.write(`${text}\n`),
  };
}

/**
 * @param {Array<Record<string, any>>} lines
 * @param {(line: Record<string, any>) => boolean} pred
 * @param {number} [ms]
 * @returns {Promise<Record<string, any>>}
 */
async function waitFor(lines, pred, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const found = lines.find(pred);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`no matching response; got ${JSON.stringify(lines)}`);
}

test("initialize negotiates the protocol version and reports capabilities/serverInfo", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home } = await setupStack(agent);
  const h = harness(createStackContext({ home, logger, probeDeps: PROBE_DEPS }));
  t.after(() => h.input.end());

  h.send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    },
  });
  h.send({
    jsonrpc: "2.0",
    id: 2,
    method: "initialize",
    params: { protocolVersion: "1999-01-01" },
  });
  h.send({ jsonrpc: "2.0", id: 3, method: "initialize" }); // no params -> -32602

  const first = await waitFor(h.lines, (l) => l.id === 1);
  assert.equal(first.result.protocolVersion, "2024-11-05");
  assert.deepEqual(first.result.capabilities, { tools: {} });
  assert.equal(first.result.serverInfo.name, "tapin");
  assert.match(first.result.serverInfo.version, /^\d+\.\d+\.\d+/);
  const second = await waitFor(h.lines, (l) => l.id === 2);
  assert.equal(second.result.protocolVersion, "2025-06-18");
  const third = await waitFor(h.lines, (l) => l.id === 3);
  assert.equal(third.error.code, -32602);
});

test("ping, notifications/initialized, tools/list round trip", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home } = await setupStack(agent);
  const h = harness(createStackContext({ home, logger, probeDeps: PROBE_DEPS }));
  t.after(() => h.input.end());

  h.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  h.send({ jsonrpc: "2.0", id: "p", method: "ping" });
  h.send({ jsonrpc: "2.0", id: 7, method: "tools/list" });

  const ping = await waitFor(h.lines, (l) => l.id === "p");
  assert.deepEqual(ping.result, {});
  const list = await waitFor(h.lines, (l) => l.id === 7);
  assert.equal(list.result.tools.length, 8);
  const tools = /** @type {Array<{ inputSchema: { additionalProperties?: boolean } }>} */ (
    list.result.tools
  );
  assert.ok(tools.every((tool) => tool.inputSchema.additionalProperties === false));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(h.lines.length, 2, "the notification produced no response");
});

test("tools/call round trip: status while locked, NEEDS_HUMAN snapshot, text after done", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home } = await setupStack(agent);
  const h = harness(createStackContext({ home, logger, probeDeps: PROBE_DEPS }));
  t.after(() => h.input.end());

  h.send({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "tapin_status", arguments: {} },
  });
  h.send({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "tapin_snapshot", arguments: {} },
  });
  const status = await waitFor(h.lines, (l) => l.id === 1);
  const st = JSON.parse(status.result.content[0].text);
  assert.equal(st.state, "locked");
  assert.equal(status.result.isError, undefined);
  const snap = await waitFor(h.lines, (l) => l.id === 2);
  assert.equal(snap.result.isError, undefined, "NEEDS_HUMAN is not an error");
  assert.ok(snap.result.content[0].text.startsWith("NEEDS_HUMAN:"));

  agent.unlock();
  agent.done();
  h.send({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "tapin_text", arguments: {} },
  });
  const text = await waitFor(h.lines, (l) => l.id === 3);
  assert.deepEqual(JSON.parse(text.result.content[0].text), {
    url: "https://example.test/login",
    text: "sign in to example",
  });
});

test("tools/call argument validation -> -32602 with data.errors; unknown tool -> -32602", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home } = await setupStack(agent);
  const h = harness(createStackContext({ home, logger, probeDeps: PROBE_DEPS }));
  t.after(() => h.input.end());

  h.send({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "tapin_navigate", arguments: {} },
  });
  h.send({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "tapin_navigate", arguments: { url: "https://x.test", extra: 1 } },
  });
  h.send({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "tapin_nope", arguments: {} },
  });
  h.send({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "tapin_click", arguments: {} },
  });

  const missing = await waitFor(h.lines, (l) => l.id === 1);
  assert.equal(missing.error.code, -32602);
  assert.ok(JSON.stringify(missing.error.data).includes("url"));
  const extra = await waitFor(h.lines, (l) => l.id === 2);
  assert.equal(extra.error.code, -32602);
  assert.ok(JSON.stringify(extra.error.data).includes("extra"));
  const unknown = await waitFor(h.lines, (l) => l.id === 3);
  assert.equal(unknown.error.code, -32602);
  assert.ok(unknown.error.message.includes("unknown tool"));
  const click = await waitFor(h.lines, (l) => l.id === 4);
  assert.ok(JSON.stringify(click.error.data).includes("selector or text"));
});

test("tools/call rejects prototype-named arguments and an over-long id", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home } = await setupStack(agent);
  const h = harness(createStackContext({ home, logger, probeDeps: PROBE_DEPS }));
  t.after(() => h.input.end());

  const prototypeArgs = JSON.parse(
    '{"url":"https://x.test","__proto__":{"polluted":1},"constructor":1,"hasOwnProperty":1}',
  );
  h.send({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "tapin_navigate", arguments: prototypeArgs },
  });
  const proto = await waitFor(h.lines, (l) => l.id === 5);
  assert.equal(proto.error.code, -32602);
  /** @type {string[]} */
  const protoErrors = proto.error.data.errors;
  assert.ok(protoErrors.some((e) => e.includes('unknown property "__proto__"')));
  assert.ok(protoErrors.some((e) => e.includes('unknown property "constructor"')));
  assert.ok(protoErrors.some((e) => e.includes('unknown property "hasOwnProperty"')));

  h.send({
    jsonrpc: "2.0",
    id: "z".repeat(300),
    method: "tools/call",
    params: { name: "tapin_status", arguments: {} },
  });
  const longId = await waitFor(h.lines, (l) => l.error?.code === -32600);
  assert.equal(longId.id, null);
});

test("protocol errors: malformed JSON -> -32700, unknown method -> -32601; stdin close resolves", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home } = await setupStack(agent);
  const h = harness(createStackContext({ home, logger, probeDeps: PROBE_DEPS }));

  h.sendRaw("not json at all");
  h.send({ jsonrpc: "2.0", id: 9, method: "resources/list" });
  const parseErr = await waitFor(h.lines, (l) => l.error && l.error.code === -32700);
  assert.equal(parseErr.id, null);
  const unknown = await waitFor(h.lines, (l) => l.id === 9);
  assert.equal(unknown.error.code, -32601);

  h.input.end();
  await Promise.race([
    h.done,
    new Promise((_, rej) => setTimeout(() => rej(new Error("server did not stop")), 2000)),
  ]);
});

test("createStackContext: NO_STACK without a stack file, fresh token read per request", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());

  const emptyHome = await tmpHome();
  const ctx = createStackContext({ home: emptyHome, logger, probeDeps: PROBE_DEPS });
  await assert.rejects(
    () => ctx.getClient(),
    (err) => err instanceof TapinError && err.code === "NO_STACK",
  );

  const { home, tokenFile } = await setupStack(agent);
  const ctx2 = createStackContext({ home, logger, probeDeps: PROBE_DEPS });
  const client = await ctx2.getClient();
  assert.equal((await client.status()).state, "locked");

  // Break the token file. The identity-verified supervisor is still alive, so F1 keeps the
  // record (a non-200 status answer is not proof the stack is gone); the next tool call
  // tries the gate and maps the 404 to its typed error. The token is re-read, never cached.
  await writeFile(tokenFile, "ffffffffffffffffffffffffffffffffffffffff\n");
  const staleClient = await ctx2.getClient();
  await assert.rejects(
    () => staleClient.status(),
    (err) => err instanceof TapinError && err.code === "AGENT_NOT_FOUND",
  );
  assert.ok(await stat(path.join(home, "run", "stack.json")), "the live record is kept");
});
