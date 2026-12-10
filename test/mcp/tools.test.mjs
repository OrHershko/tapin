import assert from "node:assert/strict";
import test from "node:test";

import { createLogger } from "../../src/logger.mjs";
import { createAgentClient } from "../../src/mcp/client.mjs";
import { findTool, listTools, NEEDS_HUMAN_TEXT, waitForEvent } from "../../src/mcp/tools.mjs";
import { createFakeAgent, FAKE_JPEG } from "./fake-agent.mjs";

/**
 * @typedef {import("../../src/mcp/tools.mjs").ToolContext} ToolContext
 * @typedef {import("../../src/mcp/tools.mjs").ToolResult} ToolResult
 */

/**
 * @param {import("./fake-agent.mjs").FakeAgent} agent
 * @param {object} [clock]
 * @param {() => number} [clock.now]
 * @param {(ms: number) => Promise<void>} [clock.sleep]
 * @returns {ToolContext}
 */
function makeCtx(agent, clock = {}) {
  return {
    getClient: async () =>
      createAgentClient({ baseUrl: agent.url, readToken: () => agent.token, timeoutMs: 5000 }),
    logger: createLogger({ level: "warn", sink: () => {} }),
    now: clock.now ?? Date.now,
    sleep: clock.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
  };
}

/**
 * @param {string} name
 * @returns {import("../../src/mcp/tools.mjs").ToolDef}
 */
function tool(name) {
  const found = findTool(name);
  assert.ok(found, `tool ${name} exists`);
  return found;
}

/**
 * @param {ToolResult} res
 * @returns {string}
 */
function textOf(res) {
  const block = res.content[0];
  assert.equal(block.type, "text");
  return String(block.text);
}

test("listTools exposes exactly the PLAN §5.6 tools, all with additionalProperties: false", () => {
  const names = listTools().map((t) => t.name);
  assert.deepEqual(names, [
    "tapin_status",
    "tapin_snapshot",
    "tapin_text",
    "tapin_navigate",
    "tapin_click",
    "tapin_type",
    "tapin_wait_for_human",
    "tapin_close",
  ]);
  for (const t of listTools()) {
    assert.equal(t.inputSchema.additionalProperties, false, `${t.name} schema`);
    assert.equal(t.inputSchema.type, "object");
  }
});

test("locked stack: action tools return NEEDS_HUMAN (isError false), status/close still work", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const ctx = makeCtx(agent);

  for (const name of [
    "tapin_snapshot",
    "tapin_text",
    "tapin_navigate",
    "tapin_click",
    "tapin_type",
  ]) {
    const args =
      name === "tapin_navigate"
        ? { url: "https://example.test/x" }
        : name === "tapin_click"
          ? { selector: "a" }
          : name === "tapin_type"
            ? { text: "hi" }
            : {};
    const res = await tool(name).run(args, ctx);
    assert.equal(res.isError, undefined, `${name} must not be an error while locked`);
    assert.ok(textOf(res).startsWith("NEEDS_HUMAN:"), `${name}: ${textOf(res)}`);
    assert.ok(textOf(res).includes("unlock the vault on your phone and press Done"));
    assert.ok(!textOf(res).includes(agent.token));
  }

  const st = await tool("tapin_status").run({}, ctx);
  assert.equal(JSON.parse(textOf(st)).state, "locked");
  const closed = await tool("tapin_close").run({}, ctx);
  assert.equal(textOf(closed), "closed");
  assert.equal(agent.state.closed, true);
});

test("open stack (after unlock+done): all tools return real results", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  agent.unlock({ restoredCookies: 2 });
  agent.done();
  const ctx = makeCtx(agent);

  const snap = await tool("tapin_snapshot").run({}, ctx);
  assert.equal(snap.content[0].type, "image");
  assert.equal(snap.content[0].mimeType, "image/jpeg");
  assert.deepEqual(Buffer.from(String(snap.content[0].data), "base64"), FAKE_JPEG);

  const text = await tool("tapin_text").run({}, ctx);
  assert.deepEqual(JSON.parse(textOf(text)), {
    url: "https://example.test/login",
    text: "sign in to example",
  });

  const nav = await tool("tapin_navigate").run({ url: "https://example.test/home?utm=1" }, ctx);
  assert.deepEqual(JSON.parse(textOf(nav)), { ok: 1, url: "https://example.test/home" });

  const click = await tool("tapin_click").run({ selector: "#go", nth: 1 }, ctx);
  assert.equal(JSON.parse(textOf(click)).ok, 1);

  const type = await tool("tapin_type").run({ text: "hello", clear: true }, ctx);
  assert.deepEqual(JSON.parse(textOf(type)), { ok: 1 });
  assert.deepEqual(agent.lastBodies.insert, { text: "hello", clear: true });

  const status = await tool("tapin_status").run({}, ctx);
  const parsed = JSON.parse(textOf(status));
  assert.equal(parsed.state, "unlocked");
  assert.equal(parsed.doneCount, 1);
  assert.equal(parsed.agent, "open");
  assert.ok(!textOf(status).includes(agent.token), "status output never contains the token");
});

test("no running stack: tools return isError true with NO_STACK, not a protocol error", async () => {
  const ctx = /** @type {ToolContext} */ ({
    getClient: async () => {
      throw new (await import("../../src/errors.mjs")).TapinError("no running stack", {
        code: "NO_STACK",
      });
    },
    logger: createLogger({ level: "warn", sink: () => {} }),
    now: Date.now,
    sleep: async () => {},
  });
  const res = await tool("tapin_status").run({}, ctx);
  assert.equal(res.isError, true);
  assert.ok(textOf(res).includes("ERROR[NO_STACK]"));
});

test("tapin_click validate requires selector or text", () => {
  assert.deepEqual(tool("tapin_click").validate?.({}), ["provide selector or text"]);
  assert.deepEqual(tool("tapin_click").validate?.({ selector: "a" }), []);
});

test("input length limits are enforced in the tools too (url 2048, text 6000)", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  agent.unlock({ restoredCookies: 1 });
  const ctx = makeCtx(agent);
  const longUrl = await tool("tapin_navigate").run(
    { url: `https://example.test/${"x".repeat(2100)}` },
    ctx,
  );
  assert.equal(longUrl.isError, true);
  assert.ok(textOf(longUrl).includes("INPUT_TOO_LONG"));
  const longText = await tool("tapin_type").run({ text: "x".repeat(6001) }, ctx);
  assert.equal(longText.isError, true);
  assert.ok(textOf(longText).includes("at most 6000"));
});

/**
 * @param {import("./fake-agent.mjs").FakeAgent} agent
 * @param {(t: number) => void} [onTick]
 * @returns {{ now: () => number, sleep: (ms: number) => Promise<void> }}
 */
function fakeClock(agent, onTick) {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
      if (onTick) onTick(t);
    },
  };
}

test("tapin_wait_for_human returns { event, elapsedMs } once the human acts", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const clock = fakeClock(agent, (now) => {
    if (now === 2000) agent.unlock();
    if (now === 4000) agent.done();
  });
  const ctx = makeCtx(agent, clock);

  const unlocked = await tool("tapin_wait_for_human").run(
    { event: "unlocked", timeoutSec: 30 },
    ctx,
  );
  assert.equal(unlocked.isError, undefined);
  assert.deepEqual(JSON.parse(textOf(unlocked)), { event: "unlocked", elapsedMs: 2000 });

  const done = await tool("tapin_wait_for_human").run({ event: "done", timeoutSec: 30 }, ctx);
  assert.deepEqual(JSON.parse(textOf(done)), { event: "done", elapsedMs: 2000 });
});

test("tapin_wait_for_human times out with a TIMEOUT: text", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const clock = fakeClock(agent);
  const ctx = makeCtx(agent, clock);
  const res = await tool("tapin_wait_for_human").run({ event: "unlocked", timeoutSec: 3 }, ctx);
  assert.equal(res.isError, true);
  assert.ok(textOf(res).startsWith("TIMEOUT:"));
  assert.ok(textOf(res).includes("within 3s"));
});

test("waitForEvent sees doneCount increase past the value at call start", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  agent.unlock();
  agent.done(); // doneCount = 1 before the call
  const clock = fakeClock(agent, (now) => {
    if (now === 1000) agent.done(); // doneCount = 2 during the wait
  });
  const client = createAgentClient({ baseUrl: agent.url, readToken: () => agent.token });
  const res = await waitForEvent({
    client,
    event: "done",
    timeoutSec: 10,
    now: clock.now,
    sleep: clock.sleep,
  });
  assert.deepEqual(res, { ok: true, event: "done", elapsedMs: 1000 });
});

test("NEEDS_HUMAN text is the exported constant", () => {
  assert.ok(NEEDS_HUMAN_TEXT.startsWith("NEEDS_HUMAN:"));
});
