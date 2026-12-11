/**
 * R2-4: `tapin start` must be atomic. Two starts on one home must never both boot a stack.
 */

import assert from "node:assert/strict";
import { spawn as realSpawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { run as startRun } from "../../src/cli/start.mjs";
import { createLogger } from "../../src/logger.mjs";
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
  assert.equal(
    (await readFile(lock, "utf8")).trim(),
    String(process.pid),
    "the lock content is published atomically with the pid",
  );
  sink.handlers.SIGTERM?.();
  assert.equal(await running, 0);
  assert.equal(await exists(lock), false, "the lock file is removed at shutdown");
});
