/**
 * F1: `tapin close` must be able to stop an identity-verified live stack without the gate,
 * and must never report success it did not achieve.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { run as closeRun } from "../../src/cli/close.mjs";
import { run as statusRun } from "../../src/cli/status.mjs";
import { createLogger } from "../../src/logger.mjs";
import { isPidAlive, writeStackFile } from "../../src/run/stack-file.mjs";
import { processStartTime } from "../../src/run/stack-probe.mjs";
import { EXIT } from "../../src/cli/common.mjs";

const STUB = fileURLToPath(new URL("./supervisor-stub.mjs", import.meta.url));
const TOKEN = "ab".repeat(24);

/**
 * @param {import("node:test").TestContext} t
 * @param {{ closeStatus?: number, token?: string }} [opts]
 * @returns {Promise<{ home: string, runDir: string, tokenFile: string, stackFile: string, linkFile: string, port: number, closed: Promise<void> }>}
 */
async function makeHomeWithGate(t, opts = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-close-fallback-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const runDir = path.join(home, "run");
  await mkdir(runDir, { recursive: true, mode: 0o700 });
  const tokenFile = path.join(runDir, "agent.token");
  const stackFile = path.join(runDir, "stack.json");
  const linkFile = path.join(runDir, "pair_link.txt");
  await writeFile(tokenFile, `${opts.token ?? TOKEN}\n`, { mode: 0o600 });
  await writeFile(linkFile, "https://example.test/?k=x\n", { mode: 0o600 });
  /** @type {() => void} */
  let resolveClosed = () => {};
  const closed = new Promise((resolve) => {
    resolveClosed = () => resolve(undefined);
  });
  const server = http.createServer((req, res) => {
    const match = /^\/([0-9a-f]{24,64})\/(status|close)$/.exec(req.url ?? "");
    if (match === null) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end('{"error":"route"}');
      return;
    }
    if (match[2] === "status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ state: "locked", agent: "locked", doneCount: 0 }));
      return;
    }
    res.writeHead(opts.closeStatus ?? 500, { "content-type": "application/json" });
    res.end('{"error":"boom"}');
    resolveClosed();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return { home, runDir, tokenFile, stackFile, linkFile, port: address.port, closed };
}

/**
 * @param {import("node:test").TestContext} t
 * @param {string[]} cleanupFiles
 * @param {{ ignoreSigterm?: boolean }} [opts]
 * @returns {Promise<import("node:child_process").ChildProcess>}
 */
async function startStub(t, cleanupFiles, opts = {}) {
  const child = spawn(process.execPath, [STUB], {
    stdio: ["ignore", "pipe", "ignore"],
    env: {
      ...process.env,
      CLOSE_STUB_CLEANUP: cleanupFiles.join(path.delimiter),
      ...(opts.ignoreSigterm ? { CLOSE_STUB_IGNORE_SIGTERM: "1" } : {}),
    },
  });
  t.after(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  });
  if (child.pid === undefined) throw new Error("stub has no pid");
  await new Promise((resolve, reject) => {
    child.stdout?.once("data", (chunk) => {
      if (String(chunk).includes("ready")) resolve(undefined);
      else reject(new Error(`unexpected stub stdout: ${String(chunk)}`));
    });
    child.once("error", reject);
  });
  return child;
}

/**
 * @param {{ home: string, tokenFile: string, stackFile: string }} fixture
 * @param {number} pid
 * @param {number} port
 * @returns {Promise<void>}
 */
async function writeRecord(fixture, pid, port) {
  const pidStart = processStartTime(pid);
  await writeStackFile(fixture.home, {
    pid,
    ...(pidStart === null ? {} : { pidStart }),
    agentPort: port,
    agentTokenFile: fixture.tokenFile,
    startedAt: new Date().toISOString(),
  });
}

/** @param {string} file @returns {Promise<boolean>} */
async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {number} pid
 * @param {number} ms
 * @returns {Promise<boolean>}
 */
async function waitDead(pid, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return !isPidAlive(pid);
}

/**
 * @param {string} file
 * @param {number} ms
 * @returns {Promise<boolean>}
 */
async function waitGone(file, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!(await exists(file))) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return !(await exists(file));
}

test("F1(d): close on a stack whose HTTP close fails SIGTERMs the supervisor, removes the files and exits 0", async (t) => {
  const fixture = await makeHomeWithGate(t, { closeStatus: 500 });
  const stub = await startStub(t, [fixture.stackFile, fixture.tokenFile, fixture.linkFile]);
  assert.ok(stub.pid !== undefined);
  await writeRecord(fixture, stub.pid, fixture.port);
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];

  const code = await closeRun(["--home", fixture.home], {
    env: {},
    io: { stdout: (text) => out.push(text), stderr: (text) => err.push(text) },
    logger: createLogger({ level: "debug", sink: () => {} }),
    probeDeps: { isTapinProcess: () => true },
    sigkillAfterMs: 1000,
    closeConfirmMs: 5000,
  });

  assert.equal(code, EXIT.OK, `stderr=${err.join("")}`);
  assert.match(out.join(""), /sent SIGTERM to pid \d+/);
  assert.match(out.join(""), /closed\n/);
  assert.match(err.join(""), /falling back to the supervisor pid/);
  assert.equal(await exists(fixture.stackFile), false, "the stack record must be gone");
  assert.equal(await exists(fixture.tokenFile), false, "the agent token must be gone");
  assert.equal(await exists(fixture.linkFile), false, "the pair link must be gone");
  assert.equal(await waitDead(/** @type {number} */ (stub.pid), 3000), true, "the gate is gone");
  assert.ok(!out.join("").includes(TOKEN) && !err.join("").includes(TOKEN));
});

test("F1(e): close when the signal path itself fails exits 1 with the reason and leaves the record", async (t) => {
  const fixture = await makeHomeWithGate(t, { closeStatus: 500 });
  const stub = await startStub(t, [fixture.stackFile, fixture.tokenFile, fixture.linkFile]);
  assert.ok(stub.pid !== undefined);
  await writeRecord(fixture, stub.pid, fixture.port);
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];

  const code = await closeRun(["--home", fixture.home], {
    env: {},
    io: { stdout: (text) => out.push(text), stderr: (text) => err.push(text) },
    logger: createLogger({ level: "debug", sink: () => {} }),
    probeDeps: { isTapinProcess: () => true },
    kill: () => {
      const error = new Error("operation not permitted");
      error.name = "Error";
      throw error;
    },
  });

  assert.equal(code, EXIT.FAILURE);
  assert.match(err.join(""), /could not stop pid \d+: operation not permitted/);
  assert.equal(await exists(fixture.stackFile), true, "a failed close must not claim success");
  assert.equal(isPidAlive(/** @type {number} */ (stub.pid)), true);
  assert.ok(!out.join("").includes("closed"), "no success line on failure");
});

test("F1: close stops a supervisor that ignores SIGTERM and still confirms the record", async (t) => {
  const fixture = await makeHomeWithGate(t, { closeStatus: 500 });
  const stub = await startStub(t, [], { ignoreSigterm: true });
  assert.ok(stub.pid !== undefined);
  await writeRecord(fixture, stub.pid, fixture.port);
  // SIGKILL cannot run the supervisor's cleanup; the test removes the files when the child
  // dies, like the kernel releasing the process's state.
  stub.once("exit", () => {
    for (const file of [fixture.stackFile, fixture.tokenFile, fixture.linkFile]) {
      void rm(file, { force: true });
    }
  });
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];

  const code = await closeRun(["--home", fixture.home], {
    env: {},
    io: { stdout: (text) => out.push(text), stderr: (text) => err.push(text) },
    logger: createLogger({ level: "debug", sink: () => {} }),
    probeDeps: { isTapinProcess: () => true },
    sigkillAfterMs: 50,
    closeConfirmMs: 5000,
  });

  const output = out.join("");
  assert.equal(code, EXIT.OK, `stderr=${err.join("")}`);
  assert.match(output, /sent SIGTERM to pid \d+/);
  if (process.platform === "win32") {
    // Windows has no POSIX signals: process.kill(pid, "SIGTERM") terminates the process, so
    // there is nothing left to escalate to. The guarantee is that the supervisor is gone,
    // the record is confirmed removed, close exits 0 and the message names the signal that
    // was actually sent (SIGTERM).
    assert.doesNotMatch(output, /sent SIGKILL to pid \d+/);
  } else {
    assert.match(output, /sent SIGKILL to pid \d+/);
  }
  assert.match(output, /closed\n/);
  assert.equal(await exists(fixture.stackFile), false, "the stack record must be gone");
  assert.equal(await waitGone(fixture.tokenFile, 3000), true, "the agent token must be gone");
  assert.equal(await waitGone(fixture.linkFile, 3000), true, "the pair link must be gone");
  assert.equal(await waitDead(/** @type {number} */ (stub.pid), 3000), true);
});

test("F1: status warns and still tries when a live stack did not answer the probe", async (t) => {
  const fixture = await makeHomeWithGate(t);
  await writeRecord(fixture, process.pid, fixture.port);
  /** @type {string[]} */
  const err = [];
  let calls = 0;
  const failingFetch = async () => {
    calls += 1;
    throw new Error("The operation was aborted due to timeout");
  };

  const code = await statusRun(["--home", fixture.home], {
    env: {},
    io: { stdout: () => {}, stderr: (text) => err.push(text) },
    logger: createLogger({ level: "debug", sink: () => {} }),
    fetch: failingFetch,
    probeDeps: { isTapinProcess: () => true, fetch: failingFetch },
    timeoutMs: 200,
  });

  assert.equal(code, EXIT.FAILURE, "the status call itself fails, but the warning is clear");
  assert.match(err.join(""), /warning: the stack is running but did not answer the status probe/);
  assert.ok(calls > 0, "the status client still contacted the gate");
  assert.equal(await exists(fixture.stackFile), true, "a slow probe must not remove the files");
});

test("F1: close still closes a live stack whose status probe failed but whose close route answers", async (t) => {
  const fixture = await makeHomeWithGate(t, { closeStatus: 200 });
  await writeRecord(fixture, process.pid, fixture.port);
  // The probe times out, but the close POST reaches the gate and the supervisor cleans up.
  const realFetch = globalThis.fetch;
  /** @type {typeof globalThis.fetch} */
  const fetch = (url, init) => {
    if (String(url).endsWith("/status")) {
      return Promise.reject(new Error("The operation was aborted due to timeout"));
    }
    return realFetch(url, init);
  };
  void fixture.closed.then(async () => {
    await rm(fixture.stackFile, { force: true });
    await rm(fixture.tokenFile, { force: true });
    await rm(fixture.linkFile, { force: true });
  });
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];

  const code = await closeRun(["--home", fixture.home], {
    env: {},
    io: { stdout: (text) => out.push(text), stderr: (text) => err.push(text) },
    logger: createLogger({ level: "debug", sink: () => {} }),
    fetch,
    probeDeps: { isTapinProcess: () => true, fetch },
    closeConfirmMs: 5000,
  });

  assert.equal(code, EXIT.OK, `stderr=${err.join("")}`);
  assert.match(err.join(""), /warning: the stack is running but did not answer the status probe/);
  assert.match(out.join(""), /closed\n/);
  assert.equal(await exists(fixture.stackFile), false);
  assert.equal(await exists(fixture.tokenFile), false);
});
