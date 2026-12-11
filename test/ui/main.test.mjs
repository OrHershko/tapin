import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { PAIR_KEY, makeBoot, realSleep, request, startStubGate, tempVaultDir } from "./helpers.mjs";

const MAIN = fileURLToPath(new URL("../../src/ui/main.mjs", import.meta.url));

/**
 * @returns {import("node:child_process").ChildProcess}
 */
function spawnMain() {
  return spawn(process.execPath, [MAIN], { stdio: ["pipe", "pipe", "pipe"] });
}

/**
 * @param {import("node:child_process").ChildProcess} child
 * @returns {{ out: () => string, err: () => string }}
 */
function capture(child) {
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk) => {
    stderr += chunk;
  });
  return { out: () => stdout, err: () => stderr };
}

/**
 * @param {import("node:child_process").ChildProcess} child
 * @returns {Promise<{ code: number | null, signal: NodeJS.Signals | null }>}
 */
function waitExit(child) {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}

/**
 * @param {() => boolean} predicate
 * @param {number} [timeoutMs]
 * @returns {Promise<void>}
 */
async function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out");
    await realSleep(10);
  }
}

/**
 * @param {string} text
 * @returns {Array<Record<string, unknown>>}
 */
function jsonLines(text) {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("main: boot line -> ready, /open works, stdin EOF -> stopped + exit 0", async (t) => {
  const gate = await startStubGate();
  const dir = tempVaultDir();
  const child = spawnMain();
  const io = capture(child);
  t.after(() => {
    child.kill();
    return gate.close().then(() => fs.rmSync(dir, { recursive: true, force: true }));
  });
  const boot = makeBoot({ gatePort: gate.port, vaultDir: dir });
  child.stdin?.write(`${JSON.stringify(boot)}\n`);
  await waitFor(() => io.out().includes("\n"));
  const events = jsonLines(io.out());
  assert.equal(events.length, 1);
  assert.equal(events[0].event, "ready");
  const port = /** @type {number} */ (events[0].port);
  assert.ok(Number.isInteger(port) && port > 0);
  const open = await request(port, "/open");
  assert.equal(open.status, 200);
  child.stdin?.end();
  const exited = await waitExit(child);
  assert.equal(exited.code, 0);
  const after = jsonLines(io.out());
  assert.equal(after.length, 2);
  assert.deepEqual(after[1], { event: "stopped", reason: "supervisor-gone" });
  for (const event of after) assert.equal(typeof event.event, "string");
  const stderr = jsonLines(io.err());
  assert.ok(stderr.length >= 1);
  for (const line of stderr) assert.equal(line.level !== undefined, true);
});

test("main: a pairing prints the paired event on stdout", async (t) => {
  const gate = await startStubGate();
  const dir = tempVaultDir();
  const child = spawnMain();
  const io = capture(child);
  t.after(() => {
    child.kill();
    return gate.close().then(() => fs.rmSync(dir, { recursive: true, force: true }));
  });
  child.stdin?.write(`${JSON.stringify(makeBoot({ gatePort: gate.port, vaultDir: dir }))}\n`);
  await waitFor(() => io.out().includes("\n"));
  const ready = jsonLines(io.out()).find((event) => event.event === "ready");
  assert.ok(ready);
  const port = /** @type {number} */ (ready.port);
  const response = await request(port, `/?k=${PAIR_KEY}`);
  assert.equal(response.status, 302);
  await waitFor(() => jsonLines(io.out()).some((event) => event.event === "paired"));
  const paired = jsonLines(io.out()).find((event) => event.event === "paired");
  assert.deepEqual(paired, { event: "paired", count: 1 });
  assert.equal(gate.requests.filter((r) => r.route === "pair").length, 1);
  child.stdin?.end();
  assert.equal((await waitExit(child)).code, 0);
});

test("main: the configured ui.port is used when non-zero", async (t) => {
  const gate = await startStubGate();
  const dir = tempVaultDir();
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", () => resolve(undefined)));
  const address = probe.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise((resolve) => probe.close(() => resolve(undefined)));
  const child = spawnMain();
  const io = capture(child);
  t.after(() => {
    child.kill();
    return gate.close().then(() => fs.rmSync(dir, { recursive: true, force: true }));
  });
  const boot = makeBoot({ gatePort: gate.port, vaultDir: dir, config: { ui: { port } } });
  child.stdin?.write(`${JSON.stringify(boot)}\n`);
  await waitFor(() => io.out().includes("\n"));
  assert.equal(jsonLines(io.out())[0].port, port);
  child.stdin?.end();
  assert.equal((await waitExit(child)).code, 0);
});

test("main: invalid boot messages exit 2 without a ready line", async (t) => {
  const cases = [
    { name: "unknown key", line: JSON.stringify({ role: "ui", bogus: 1 }) },
    { name: "not json", line: "not json" },
  ];
  for (const item of cases) {
    const child = spawnMain();
    const io = capture(child);
    t.after(() => child.kill());
    child.stdin?.write(`${item.line}\n`);
    const exited = await waitExit(child);
    assert.equal(exited.code, 2, item.name);
    assert.equal(io.out(), "", item.name);
    assert.match(io.err(), /invalid boot message/, item.name);
  }
});

test("main: EOF before a boot line exits 2", async (t) => {
  const child = spawnMain();
  const io = capture(child);
  t.after(() => child.kill());
  child.stdin?.end();
  const exited = await waitExit(child);
  assert.equal(exited.code, 2);
  assert.equal(io.out(), "");
  assert.match(io.err(), /invalid boot message/);
});

test("main: a listen failure exits 1", async (t) => {
  const gate = await startStubGate();
  const dir = tempVaultDir();
  const blocker = http.createServer();
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", () => resolve(undefined)));
  const address = blocker.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const child = spawnMain();
  const io = capture(child);
  t.after(() => {
    child.kill();
    return new Promise((resolve) => blocker.close(() => resolve(undefined))).then(() =>
      gate.close().then(() => fs.rmSync(dir, { recursive: true, force: true })),
    );
  });
  const boot = makeBoot({ gatePort: gate.port, vaultDir: dir, config: { ui: { port } } });
  child.stdin?.write(`${JSON.stringify(boot)}\n`);
  const exited = await waitExit(child);
  assert.equal(exited.code, 1);
  assert.equal(io.out(), "");
  assert.match(io.err(), /ui failed to start/);
});

test("main: SIGTERM (POSIX) or stdin EOF (Windows) shuts down cleanly", async (t) => {
  const gate = await startStubGate();
  const dir = tempVaultDir();
  const child = spawnMain();
  const io = capture(child);
  t.after(() => {
    child.kill();
    return gate.close().then(() => fs.rmSync(dir, { recursive: true, force: true }));
  });
  child.stdin?.write(`${JSON.stringify(makeBoot({ gatePort: gate.port, vaultDir: dir }))}\n`);
  await waitFor(() => io.out().includes("\n"));
  if (process.platform === "win32") {
    // Windows has no SIGTERM: child.kill("SIGTERM") is TerminateProcess, which cannot run
    // a handler. The documented clean shutdown path there is stdin EOF (supervisor gone).
    child.stdin?.end();
    const exited = await waitExit(child);
    assert.equal(exited.code, 0);
    assert.deepEqual(jsonLines(io.out()).at(-1), {
      event: "stopped",
      reason: "supervisor-gone",
    });
    return;
  }
  child.kill("SIGTERM");
  const exited = await waitExit(child);
  assert.equal(exited.code, 0);
  const events = jsonLines(io.out());
  assert.deepEqual(events.at(-1), { event: "stopped", reason: "signal" });
});

test("main: path is absolute to the UI entry point", () => {
  assert.equal(path.isAbsolute(MAIN), true);
});

test("main: EOF during startup does not leave an orphaned server", async (t) => {
  const gate = await startStubGate();
  const dir = tempVaultDir();
  const child = spawnMain();
  const io = capture(child);
  t.after(() => {
    child.kill();
    return gate.close().then(() => fs.rmSync(dir, { recursive: true, force: true }));
  });
  child.stdin?.write(`${JSON.stringify(makeBoot({ gatePort: gate.port, vaultDir: dir }))}\n`);
  child.stdin?.end();
  const exited = await waitExit(child);
  assert.equal(exited.code, 0);
  const events = jsonLines(io.out());
  if (events.length > 0) {
    assert.deepEqual(events.at(-1), { event: "stopped", reason: "supervisor-gone" });
  }
});
