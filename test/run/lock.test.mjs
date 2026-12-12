/**
 * R2-4: `tapin start` must be atomic. Two starts on one home must never both boot a stack.
 */

import assert from "node:assert/strict";
import { spawn as realSpawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { run as startRun } from "../../src/cli/start.mjs";
import { UsageError } from "../../src/errors.mjs";
import { createLogger } from "../../src/logger.mjs";
import { acquireStackLock, releaseStackLock } from "../../src/run/lock.mjs";
import { processStartTime } from "../../src/run/stack-probe.mjs";
import { GATE_FAKE, UI_FAKE, testRng } from "./supervisor-harness.mjs";

/**
 * @returns {{ out: string[], err: string[], handlers: Record<string, () => void> }}
 */
function makeSink() {
  return { out: [], err: [], handlers: {} };
}

/**
 * @param {import("node:test").TestContext} t
 * @returns {Promise<string>}
 */
async function tmpDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tapin-lock-"));
  t.after(() => {
    if (process.env.FAKE_CHILD_STATE === dir) delete process.env.FAKE_CHILD_STATE;
  });
  return dir;
}

/**
 * @param {string} file
 * @returns {Promise<boolean>}
 */
async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Launch one `tapin start` in this process with the fake children and a chosen port pair.
 *
 * @param {string} home
 * @param {string} stateDir
 * @param {number} uiPort
 * @param {number} gatePort
 * @param {{ out: string[], err: string[], handlers: Record<string, () => void> }} sink
 * @returns {Promise<number>}
 */
async function launch(home, stateDir, uiPort, gatePort, sink) {
  process.env.FAKE_CHILD_STATE = stateDir;
  return startRun(
    [
      "--site",
      "example",
      "--home",
      home,
      "--ui-port",
      String(uiPort),
      "--gate-port",
      String(gatePort),
    ],
    {
      env: {},
      io: { stdout: (text) => sink.out.push(text), stderr: (text) => sink.err.push(text) },
      logger: createLogger({ level: "debug", sink: () => {} }),
      spawn: realSpawn,
      gateMain: GATE_FAKE,
      uiMain: UI_FAKE,
      rng: testRng(),
      probeDeps: { isTapinProcess: () => true },
      readyTimeoutMs: 5000,
      closeTimeoutMs: 800,
      shutdownWaitMs: 1500,
      pairPollMs: 20,
      pairWindowMs: 60000,
      signals: ["SIGTERM"],
      onSignal: (sig, fn) => {
        sink.handlers[sig] = fn;
      },
      offSignal: () => {},
    },
  );
}

test("two starts in the same tick: exactly one READY, the other exits 2 naming the live pid", async (t) => {
  const home = await tmpDir(t);
  const stateDir = await tmpDir(t);
  const a = makeSink();
  const b = makeSink();
  const running = [
    launch(home, stateDir, 19341, 19340, a),
    launch(home, stateDir, 19351, 19350, b),
  ];
  const deadline = Date.now() + 5000;
  while (
    Date.now() < deadline &&
    !a.out.some((l) => l.startsWith("READY")) &&
    !b.out.some((l) => l.startsWith("READY"))
  ) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const aReady = a.out.some((l) => l.startsWith("READY"));
  const bReady = b.out.some((l) => l.startsWith("READY"));
  assert.equal(Number(aReady) + Number(bReady), 1, `a=${JSON.stringify(a)} b=${JSON.stringify(b)}`);

  const [aCode, bCode] = await Promise.all([
    aReady ? Promise.resolve(0) : running[0],
    bReady ? Promise.resolve(0) : running[1],
  ]);
  const loser = aReady ? { code: bCode, err: b.err } : { code: aCode, err: a.err };
  assert.equal(loser.code, 2, "the loser must exit 2");
  assert.ok(
    loser.err.join("").includes(`pid ${process.pid}`),
    `the loser names the live pid: ${loser.err.join("")}`,
  );

  // Stop the winner; its promise then resolves and the run dir (including the lock) is empty.
  const winnerSink = aReady ? a : b;
  const winnerPromise = aReady ? running[0] : running[1];
  winnerSink.handlers.SIGTERM?.();
  assert.equal(await winnerPromise, 0);
  assert.deepEqual(await readdir(path.join(home, "run")), []);
  assert.equal(await exists(path.join(home, "run", "stack.lock")), false);
});

test("a stale lock from a dead pid is cleaned and the next start succeeds", async (t) => {
  const home = await tmpDir(t);
  const stateDir = await tmpDir(t);
  const runDir = path.join(home, "run");
  await mkdir(runDir, { recursive: true });
  await writeFile(path.join(runDir, "stack.lock"), "999999999\n", { mode: 0o600 });
  const sink = makeSink();
  const running = launch(home, stateDir, 19361, 19360, sink);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !sink.out.some((l) => l.startsWith("READY"))) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(
    sink.out.some((l) => l.startsWith("READY")),
    sink.err.join(""),
  );
  sink.handlers.SIGTERM?.();
  assert.equal(await running, 0);
  assert.deepEqual(await readdir(runDir), []);
});

test("the lock file is held while the stack runs and gone after a normal stop", async (t) => {
  const home = await tmpDir(t);
  const stateDir = await tmpDir(t);
  const sink = makeSink();
  const running = launch(home, stateDir, 19371, 19370, sink);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !sink.out.some((l) => l.startsWith("READY"))) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const lock = path.join(home, "run", "stack.lock");
  assert.equal(await exists(lock), true, "the lock file exists while the stack runs");
  const lockRecord = JSON.parse(await readFile(lock, "utf8"));
  assert.equal(lockRecord.pid, process.pid, "the lock content is published atomically");
  assert.equal(
    lockRecord.pidStart,
    processStartTime(process.pid),
    "the lock carries the pid start time so a reused pid is detected",
  );
  sink.handlers.SIGTERM?.();
  assert.equal(await running, 0);
  assert.equal(await exists(lock), false, "the lock file is removed at shutdown");
});

test("F5: the reviewer interleave cannot let two starts acquire a stale lock", async (t) => {
  const home = await tmpDir(t);
  const runDir = path.join(home, "run");
  await mkdir(runDir, { recursive: true });
  await writeFile(path.join(runDir, "stack.lock"), "999999999\n", { mode: 0o600 });
  /** @type {number | null} */
  let innerFd = null;

  assert.throws(
    () =>
      acquireStackLock(runDir, {
        isTapinProcess: (pid) => pid === process.pid,
        beforeStaleRemove: () => {
          // The second start races exactly between the first start's probe and its removal.
          if (innerFd === null) innerFd = acquireStackLock(runDir);
        },
      }),
    (err) => err instanceof UsageError && /live tapin stack already exists/.test(err.message),
    "the start that probed the stale lock must lose once a fresh lock replaced it",
  );
  assert.notEqual(innerFd, null, "the racing start acquired the lock");
  await releaseStackLock(runDir, innerFd);
  assert.equal(await exists(path.join(runDir, "stack.lock")), false);
});

test("F5: a lock rewritten in place (same inode, new content) is never removed by the loser", async (t) => {
  const home = await tmpDir(t);
  const runDir = path.join(home, "run");
  await mkdir(runDir, { recursive: true });
  const lock = path.join(runDir, "stack.lock");
  await writeFile(lock, "999999999\n", { mode: 0o600 });
  const fresh = `${JSON.stringify({ pid: process.pid })}\n`;

  assert.throws(
    () =>
      acquireStackLock(runDir, {
        isTapinProcess: (pid) => pid === process.pid,
        beforeStaleRemove: () => {
          // A racing start publishes its lock at the same path while the stale inode is still there
          // (a freed inode is reused on tmpfs, so dev/ino can match the probed stale file).
          writeFileSync(lock, fresh);
        },
      }),
    (err) => err instanceof UsageError && /live tapin stack already exists/.test(err.message),
    "the loser must not delete a lock that was replaced under it",
  );
  assert.equal(await readFile(lock, "utf8"), fresh, "the replacement lock survives");
  await releaseStackLock(runDir, null);
});

test("F5: two starts racing on a stale lock -> exactly one wins", async (t) => {
  const home = await tmpDir(t);
  const stateDir = await tmpDir(t);
  const runDir = path.join(home, "run");
  await mkdir(runDir, { recursive: true });
  await writeFile(path.join(runDir, "stack.lock"), "999999999\n", { mode: 0o600 });
  const a = makeSink();
  const b = makeSink();
  const running = [
    launch(home, stateDir, 19441, 19440, a),
    launch(home, stateDir, 19451, 19450, b),
  ];
  const deadline = Date.now() + 5000;
  while (
    Date.now() < deadline &&
    !a.out.some((l) => l.startsWith("READY")) &&
    !b.out.some((l) => l.startsWith("READY"))
  ) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const aReady = a.out.some((l) => l.startsWith("READY"));
  const bReady = b.out.some((l) => l.startsWith("READY"));
  assert.equal(Number(aReady) + Number(bReady), 1, `a=${JSON.stringify(a)} b=${JSON.stringify(b)}`);
  const [aCode, bCode] = await Promise.all([
    aReady ? Promise.resolve(0) : running[0],
    bReady ? Promise.resolve(0) : running[1],
  ]);
  const loser = aReady ? { code: bCode, err: b.err } : { code: aCode, err: a.err };
  assert.equal(loser.code, 2, "the loser must exit 2");
  assert.ok(loser.err.join("").includes("live tapin stack already exists"), loser.err.join(""));

  const winnerSink = aReady ? a : b;
  const winnerPromise = aReady ? running[0] : running[1];
  winnerSink.handlers.SIGTERM?.();
  assert.equal(await winnerPromise, 0);
  assert.deepEqual(await readdir(runDir), []);
});

test("F5: releaseStackLock leaves a lock whose content is not this process", async (t) => {
  const home = await tmpDir(t);
  const runDir = path.join(home, "run");
  await mkdir(runDir, { recursive: true });
  const lock = path.join(runDir, "stack.lock");
  await writeFile(lock, `${JSON.stringify({ pid: 999999999, pidStart: "999" })}\n`, {
    mode: 0o600,
  });

  await releaseStackLock(runDir, null);

  assert.equal(await exists(lock), true, "another process's lock must never be deleted");
});

test("a live lock whose identity cannot be verified is never taken over", async (t) => {
  const home = await tmpDir(t);
  const runDir = path.join(home, "run");
  await mkdir(runDir, { recursive: true });
  const lock = path.join(runDir, "stack.lock");
  const holder = realSpawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    stdio: "ignore",
  });
  t.after(() => {
    try {
      holder.kill("SIGKILL");
    } catch {
      // already gone
    }
  });
  assert.ok(holder.pid !== undefined);
  await writeFile(lock, `${JSON.stringify({ pid: holder.pid })}\n`, { mode: 0o600 });

  assert.throws(
    () =>
      acquireStackLock(runDir, {
        identityState: () => ({ state: "unknown", reason: "the identity probe timed out" }),
      }),
    (err) => err instanceof UsageError && /live tapin stack already exists/.test(err.message),
    "an unverified live lock must not be replaced",
  );
  assert.equal(await exists(lock), true, "the unverified lock is left in place");
  const content = JSON.parse(await readFile(lock, "utf8"));
  assert.equal(content.pid, holder.pid, "the lock still belongs to the live process");
});

test("F6: a lock whose pidStart mismatches is stale even when the pid is alive", async (t) => {
  const home = await tmpDir(t);
  const runDir = path.join(home, "run");
  await mkdir(runDir, { recursive: true });
  const lock = path.join(runDir, "stack.lock");
  await writeFile(lock, `${JSON.stringify({ pid: process.pid, pidStart: "reused-pid-start" })}\n`, {
    mode: 0o600,
  });

  const fd = acquireStackLock(runDir);
  const content = JSON.parse(await readFile(lock, "utf8"));
  assert.equal(content.pid, process.pid);
  assert.equal(content.pidStart, processStartTime(process.pid));
  await releaseStackLock(runDir, fd);
  assert.equal(await exists(lock), false);
});
