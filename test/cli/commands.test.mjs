import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { writeStackFile } from "../../src/run/stack-file.mjs";
import { createFakeAgent } from "../mcp/fake-agent.mjs";
import { makeStack, spawnCli } from "./cli-harness.mjs";

test("tapin status prints the status JSON with secrets absent (locked stack)", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home } = await makeStack(t, agent);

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
  const { home } = await makeStack(t, agent);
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
  const { home } = await makeStack(t, agent);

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
  const { home } = await makeStack(t, agent);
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
  const { home } = await makeStack(t, agent);
  agent.unlock();
  // Register the CLI first, then press Done: `tapin wait --event done` only reports a Done
  // that happens AFTER it starts (it baselines doneCount in its first status call), so a
  // Done that arrives before the baseline is correctly NOT reported. Three status requests
  // precede the baseline: requireStack's liveness probe, the context's second probe, then
  // waitForEvent's baseline. Wait for all three instead of guessing a startup delay
  // (Windows under load can exceed 900 ms).
  const handle = spawnCli(["wait", "--event", "done", "--timeout", "10", "--home", home]);
  handle.end();
  const statusCount = () => agent.seenPaths.filter((p) => p.endsWith("/status")).length;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && statusCount() < 3) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(statusCount() >= 3, "the CLI made its baseline status request");
  agent.done();

  const { code } = await handle.exited;
  assert.equal(code, 0);
  assert.equal(JSON.parse(handle.stdoutText()).event, "done");
});

test("tapin wait times out -> exit 3 with TIMEOUT: on stderr", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home } = await makeStack(t, agent);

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
  const { home } = await makeStack(t, agent);
  // overwrite the pid with one that is gone: reuse the harness trick — spawn and reap a child
  const { spawn } = await import("node:child_process");
  const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const deadPid = await new Promise((resolve) => dead.on("exit", () => resolve(dead.pid ?? 0)));
  const { writeStackFile } = await import("../../src/run/stack-file.mjs");
  const { tokenFile } = await makeStack(t, agent);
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

test("tapin close with a stale record and a stranger port -> nothing to close, token stays home", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-cli-"));
  const runDir = path.join(home, "run");
  await mkdir(runDir, { recursive: true, mode: 0o700 });
  const token = "cd".repeat(24);
  const tokenFile = path.join(runDir, "agent.token");
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  await writeFile(path.join(runDir, "pair_link.txt"), "link\n", { mode: 0o600 });
  /** @type {string[]} */
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":1}');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const unrelated = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    stdio: "ignore",
  });
  t.after(() => {
    try {
      unrelated.kill("SIGKILL");
    } catch {
      // already gone
    }
  });
  assert.ok(unrelated.pid !== undefined);
  await writeStackFile(home, {
    pid: unrelated.pid,
    agentPort: address.port,
    agentTokenFile: tokenFile,
    startedAt: new Date().toISOString(),
  });

  const handle = spawnCli(["close", "--home", home]);
  handle.end();
  const { code } = await handle.exited;

  assert.equal(code, 0, `stderr=${handle.stderrText()}`);
  assert.match(handle.stdoutText(), /nothing to close/);
  assert.deepEqual(requests, [], "the agent token must never reach the stranger");
  await assert.rejects(stat(path.join(home, "run", "stack.json")));
  await assert.rejects(stat(tokenFile));
  assert.ok(!handle.stdoutText().includes(token) && !handle.stderrText().includes(token));
});

test("tapin wait --event done does not report a Done that happened before it started", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home } = await makeStack(t, agent);
  agent.unlock();
  agent.done();
  const handle = spawnCli(["wait", "--event", "done", "--timeout", "2", "--home", home]);
  handle.end();
  const { code } = await handle.exited;
  assert.equal(code, 3);
  assert.ok(handle.stderrText().startsWith("TIMEOUT:"));
});
