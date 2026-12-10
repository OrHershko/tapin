import assert from "node:assert/strict";
import test from "node:test";

import { createFakeAgent } from "../mcp/fake-agent.mjs";
import { makeStack, spawnCli } from "./cli-harness.mjs";

test("tapin status prints the status JSON with secrets absent (locked stack)", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home } = await makeStack(agent);

  const handle = spawnCli(["status", "--home", home]);
  handle.end();
  const { code } = await handle.exited;
  assert.equal(code, 0);
  const status = JSON.parse(handle.stdoutText());
  assert.equal(status.state, "locked");
  assert.equal(status.agent, "locked");
  assert.equal(status.doneCount, 0);
  assert.deepEqual(status.sites, ["example"]);
  assert.ok(!handle.stdoutText().includes(agent.token), "token must not appear in output");
  assert.ok(!handle.stderrText().includes(agent.token));
});

test("tapin status reflects unlocked/done after the owner acts", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home } = await makeStack(agent);
  agent.unlock();
  agent.done();

  const handle = spawnCli(["status", "--home", home]);
  handle.end();
  const { code } = await handle.exited;
  assert.equal(code, 0);
  const status = JSON.parse(handle.stdoutText());
  assert.equal(status.state, "unlocked");
  assert.equal(status.agent, "open");
  assert.equal(status.doneCount, 1);
  assert.ok(status.doneAt);
});

test("tapin close closes the stack (works while locked)", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home } = await makeStack(agent);

  const handle = spawnCli(["close", "--home", home]);
  handle.end();
  const { code } = await handle.exited;
  assert.equal(code, 0);
  assert.equal(handle.stdoutText(), "closed\n");
  assert.equal(agent.state.closed, true);
  assert.ok(agent.seenPaths.some((p) => p.endsWith("/close")));
});

test("tapin wait --event unlocked exits 0 with {event, elapsedMs} once unlocked", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home } = await makeStack(agent);
  setTimeout(() => agent.unlock(), 300);

  const handle = spawnCli(["wait", "--event", "unlocked", "--timeout", "10", "--home", home]);
  handle.end();
  const { code } = await handle.exited;
  assert.equal(code, 0);
  const res = JSON.parse(handle.stdoutText());
  assert.equal(res.event, "unlocked");
  assert.equal(typeof res.elapsedMs, "number");
  assert.ok(res.elapsedMs >= 0);
});

test("tapin wait --event done exits 0 when doneCount increases", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home } = await makeStack(agent);
  agent.unlock();
  // Register the CLI first, then press Done: `tapin wait --event done` only reports a Done
  // that happens AFTER it starts (it baselines doneCount in its first poll), so a Done that
  // arrives before the baseline is correctly NOT reported.
  const handle = spawnCli(["wait", "--event", "done", "--timeout", "10", "--home", home]);
  handle.end();
  setTimeout(() => agent.done(), 900);

  const { code } = await handle.exited;
  assert.equal(code, 0);
  assert.equal(JSON.parse(handle.stdoutText()).event, "done");
});

test("tapin wait times out -> exit 3 with TIMEOUT: on stderr", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home } = await makeStack(agent);

  const handle = spawnCli(["wait", "--event", "unlocked", "--timeout", "2", "--home", home]);
  handle.end();
  const { code } = await handle.exited;
  assert.equal(code, 3);
  assert.ok(handle.stderrText().startsWith("TIMEOUT:"));
  assert.ok(handle.stderrText().includes("within 2s"));
  assert.equal(handle.stdoutText(), "");
});

test("tapin wait with a dead stack (stale pid in stack.json) -> exit 4", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home } = await makeStack(agent);
  // overwrite the pid with one that is gone: reuse the harness trick — spawn and reap a child
  const { spawn } = await import("node:child_process");
  const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const deadPid = await new Promise((resolve) => dead.on("exit", () => resolve(dead.pid ?? 0)));
  const { writeStackFile } = await import("../../src/run/stack-file.mjs");
  const { tokenFile } = await makeStack(agent);
  await writeStackFile(home, {
    pid: deadPid,
    agentPort: agent.port,
    agentTokenFile: tokenFile,
    startedAt: new Date().toISOString(),
  });

  const handle = spawnCli(["status", "--home", home]);
  handle.end();
  const { code } = await handle.exited;
  assert.equal(code, 4);
  assert.ok(handle.stderrText().includes("no running stack"));
});

test("tapin wait --event done does not report a Done that happened before it started", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home } = await makeStack(agent);
  agent.unlock();
  agent.done();
  const handle = spawnCli(["wait", "--event", "done", "--timeout", "2", "--home", home]);
  handle.end();
  const { code } = await handle.exited;
  assert.equal(code, 3);
  assert.ok(handle.stderrText().startsWith("TIMEOUT:"));
});
