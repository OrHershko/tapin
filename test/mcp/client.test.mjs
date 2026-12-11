import assert from "node:assert/strict";
import test from "node:test";

import { LockedError, TapinError } from "../../src/errors.mjs";
import { createAgentClient, isLoopbackBaseUrl, isLoopbackHostname } from "../../src/mcp/client.mjs";
import { createFakeAgent, FAKE_JPEG } from "./fake-agent.mjs";

/**
 * @param {import("./fake-agent.mjs").FakeAgent} agent
 * @param {Partial<import("../../src/mcp/client.mjs").AgentClientOptions>} [overrides]
 */
function clientFor(agent, overrides = {}) {
  return createAgentClient({
    baseUrl: agent.url,
    readToken: () => agent.token,
    ...overrides,
  });
}

test("loopback checks", () => {
  assert.equal(isLoopbackHostname("127.0.0.1"), true);
  assert.equal(isLoopbackHostname("127.0.0.2"), true);
  assert.equal(isLoopbackHostname("::1"), true);
  assert.equal(isLoopbackHostname("localhost"), true);
  assert.equal(isLoopbackHostname("app.localhost"), true);
  assert.equal(isLoopbackHostname("example.com"), false);
  assert.equal(isLoopbackHostname("192.168.1.5"), false);
  assert.equal(isLoopbackHostname("169.254.169.254"), false);
  assert.equal(isLoopbackBaseUrl("http://127.0.0.1:9340"), true);
  assert.equal(isLoopbackBaseUrl("http://[::1]:9340/"), true);
  assert.equal(isLoopbackBaseUrl("http://localhost:9340"), true);
  assert.equal(isLoopbackBaseUrl("https://example.test"), false);
  assert.equal(isLoopbackBaseUrl("file:///etc/passwd"), false);
  assert.equal(isLoopbackBaseUrl("not a url"), false);
});

test("createAgentClient refuses non-loopback base URLs unless allowRemote", () => {
  assert.throws(
    () => createAgentClient({ baseUrl: "http://169.254.169.254:9340", readToken: () => "x" }),
    (err) => err instanceof TapinError && err.code === "NON_LOOPBACK_BASE_URL",
  );
  assert.throws(
    () => createAgentClient({ baseUrl: "https://example.test", readToken: () => "x" }),
    (err) => err instanceof TapinError && err.code === "NON_LOOPBACK_BASE_URL",
  );
  assert.throws(
    () => createAgentClient({ baseUrl: "file:///x", readToken: () => "x" }),
    (err) => err instanceof TapinError && err.code === "INVALID_BASE_URL",
  );
  assert.throws(
    () => createAgentClient({ baseUrl: "http://127.0.0.1:9340" }),
    (err) => err instanceof TapinError && err.code === "INVALID_CLIENT_OPTIONS",
  );
  // allowRemote only lifts the loopback restriction, the URL must still be http(s)
  const remote = createAgentClient({
    baseUrl: "http://example.test:9340",
    readToken: () => "x",
    allowRemote: true,
    fetch: async () => new Response(JSON.stringify({ ok: 1 }), { status: 200 }),
  });
  assert.equal(typeof remote.status, "function");
});

test("lock matrix (docs/api.md §2.32): L and U -> LockedError, O -> works; status/close always work", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const client = clientFor(agent);

  // L: locked
  for (const call of [
    () => client.snap(),
    () => client.text(),
    () => client.probe(),
    () => client.navigate("https://example.test/x"),
    () => client.click({ selector: "a" }),
    () => client.insert({ text: "hi" }),
  ]) {
    await assert.rejects(call, (err) => err instanceof LockedError && err.code === "LOCKED");
  }
  const st = await client.status();
  assert.equal(st.state, "locked");
  assert.deepEqual(await client.close(), { ok: 1 }); // close works while locked
  assert.equal(agent.state.closed, true);

  // U: unlocked but agent shut (no restored session, no done)
  agent.state.closed = false;
  agent.unlock();
  await assert.rejects(
    () => client.text(),
    (err) => err instanceof LockedError,
  );
  assert.equal((await client.status()).agent, "locked");

  // O: done pressed
  agent.done();
  assert.equal((await client.status()).agent, "open");
  const text = await client.text();
  assert.deepEqual(text, { url: "https://example.test/login", text: "sign in to example" });
  const snap = await client.snap();
  assert.ok(Buffer.isBuffer(snap));
  assert.deepEqual(snap, FAKE_JPEG);
  const probe = await client.probe();
  assert.deepEqual(probe, { active: null, inputs: [] });
});

test("earlier-version locked message also maps to LockedError", async (t) => {
  const agent = createFakeAgent({ oldLockedMessage: true });
  await agent.listen();
  t.after(() => agent.close());
  await assert.rejects(
    () => clientFor(agent).text(),
    (err) => err instanceof LockedError,
  );
});

test("typed methods send the documented wire format (token in path, JSON bodies)", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  agent.unlock({ restoredCookies: 3 });
  const client = clientFor(agent);

  const nav = await client.navigate("https://example.test/dashboard?a=1");
  assert.deepEqual(nav, { ok: 1, url: "https://example.test/dashboard" });
  assert.deepEqual(agent.lastBodies.nav, { url: "https://example.test/dashboard?a=1" });

  const click = await client.click({ selector: "#go", nth: 2, exact: true });
  assert.equal(click.ok, 1);
  assert.deepEqual(agent.lastBodies.click, { selector: "#go", nth: 2, exact: true });

  const ins = await client.insert({ text: "hello", clear: true });
  assert.deepEqual(ins, { ok: 1 });
  assert.deepEqual(agent.lastBodies.insert, { text: "hello", clear: true });

  for (const p of agent.seenPaths) {
    assert.ok(p.startsWith(`/${agent.token}/`), `token rides in the path: ${p}`);
  }
});

test("HTTP error mapping: 400 -> AGENT_BAD_REQUEST, 404 bad token -> AGENT_NOT_FOUND", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  agent.unlock({ restoredCookies: 1 });
  const client = clientFor(agent);
  await assert.rejects(
    () => client.navigate("http://insecure.test/"),
    (err) =>
      err instanceof TapinError &&
      err.code === "AGENT_BAD_REQUEST" &&
      err.message.includes("host not allowed"),
  );
  await assert.rejects(
    () => client.click({}),
    (err) =>
      err instanceof TapinError &&
      err.code === "AGENT_BAD_REQUEST" &&
      err.message.includes("text or selector"),
  );
  const badToken = createAgentClient({ baseUrl: agent.url, readToken: () => "f".repeat(36) });
  await assert.rejects(
    () => badToken.status(),
    (err) =>
      err instanceof TapinError &&
      err.code === "AGENT_NOT_FOUND" &&
      err.message.includes("not found"),
  );
});

test("network and timeout failures map to stable codes and never leak the token", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const token = agent.token;

  const netErr = createAgentClient({
    baseUrl: agent.url,
    readToken: () => token,
    fetch: async () => {
      throw new TypeError(
        `fetch failed: connect ECONNREFUSED 127.0.0.1:1 for ${agent.url}/${token}/status`,
      );
    },
  });
  await assert.rejects(
    () => netErr.status(),
    (err) =>
      err instanceof TapinError &&
      err.code === "AGENT_NETWORK" &&
      !err.message.includes(token) &&
      !JSON.stringify(err).includes(token),
  );

  const hung = createAgentClient({
    baseUrl: agent.url,
    readToken: () => token,
    timeoutMs: 25,
    fetch: () => new Promise(() => {}),
  });
  await assert.rejects(
    () => hung.status(),
    (err) =>
      err instanceof TapinError && err.code === "AGENT_TIMEOUT" && !err.message.includes(token),
  );
});

test("readToken is called fresh on every request; token read failures map to codes", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  agent.unlock({ restoredCookies: 1 });
  let calls = 0;
  const client = createAgentClient({
    baseUrl: agent.url,
    readToken: () => {
      calls += 1;
      return agent.token;
    },
  });
  await client.status();
  await client.status();
  assert.equal(calls, 2, "token is read fresh per request");
  assert.equal(agent.seenPaths.length, 2);

  const failing = createAgentClient({
    baseUrl: agent.url,
    readToken: () => {
      throw new Error("EACCES");
    },
  });
  await assert.rejects(
    () => failing.status(),
    (err) => err instanceof TapinError && err.code === "AGENT_TOKEN_READ",
  );
  const empty = createAgentClient({ baseUrl: agent.url, readToken: () => "  " });
  await assert.rejects(
    () => empty.status(),
    (err) => err instanceof TapinError && err.code === "AGENT_TOKEN_EMPTY",
  );
});
