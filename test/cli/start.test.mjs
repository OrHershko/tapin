import assert from "node:assert/strict";
import { spawn as realSpawn } from "node:child_process";
import { mkdtemp, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { run as startRun } from "../../src/cli/start.mjs";
import { createLogger } from "../../src/logger.mjs";
import { writeStackFile } from "../../src/run/stack-file.mjs";
import { GATE_FAKE, UI_FAKE, testRng } from "../run/supervisor-harness.mjs";
import { spawnCli } from "./cli-harness.mjs";

/**
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
 */
async function runCli(args, env = {}) {
  const handle = spawnCli(args, { env });
  handle.end();
  const { code } = await handle.exited;
  return { code, stdout: handle.stdoutText(), stderr: handle.stderrText() };
}

/**
 * Kill the supervisor a test started, if it is still running.
 *
 * The supervisor owns real child processes. When an assertion fails before the signal is
 * delivered, `node --test` would never exit because the children keep the pipes open.
 *
 * @param {string} home
 * @returns {Promise<void>}
 */
async function killStackIfRunning(home) {
  const { readFile } = await import("node:fs/promises");
  /** @type {number} */
  let pid;
  try {
    pid = JSON.parse(await readFile(path.join(home, "run", "stack.json"), "utf8")).pid;
  } catch {
    return;
  }
  if (!Number.isInteger(pid) || pid === process.pid) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  await new Promise((r) => setTimeout(r, 400));
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

test("tapin start without --site -> exit 2 with usage", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-start-"));
  const res = await runCli(["start", "--home", home]);
  assert.equal(res.code, 2);
  assert.ok(res.stderr.includes("--site"), res.stderr);
});

test("tapin start --site <unknown> -> exit 2 naming the site and known ids", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-start-"));
  const res = await runCli(["start", "--site", "nosuch", "--home", home]);
  assert.equal(res.code, 2);
  assert.ok(res.stderr.includes("unknown site id"), res.stderr);
  assert.ok(res.stderr.includes("example"), res.stderr);
});

test("tapin start --config <missing> -> exit 2 with ConfigError message and path", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-start-"));
  const missing = path.join(home, "nope.json");
  const res = await runCli(["start", "--site", "example", "--config", missing, "--home", home]);
  assert.equal(res.code, 2);
  assert.ok(res.stderr.includes("not found"), res.stderr);
  assert.ok(res.stderr.includes(missing), res.stderr);
});

test("tapin start --ui-port abc -> exit 2 ConfigError", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-start-"));
  const res = await runCli(["start", "--site", "example", "--ui-port", "abc", "--home", home]);
  assert.equal(res.code, 2);
  assert.ok(res.stderr.includes("--ui-port"), res.stderr);
});

test("tapin start with a LIVE stack in <home>/run -> exit 2 UsageError, nothing started", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-start-"));
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(path.join(home, "run"), { recursive: true });
  await writeFile(path.join(home, "run", "agent.token"), "ab".repeat(24) + "\n", {
    mode: 0o600,
  });
  await writeStackFile(home, {
    pid: process.pid,
    agentPort: 9340,
    agentTokenFile: path.join(home, "run", "agent.token"),
    startedAt: new Date().toISOString(),
  });
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const code = await startRun(["--site", "example", "--home", home], {
    env: {},
    io: { stdout: (text) => out.push(text), stderr: (text) => err.push(text) },
    logger: createLogger({ level: "debug", sink: () => {} }),
    probeDeps: {
      isTapinProcess: () => true,
      fetch: async () =>
        new Response(JSON.stringify({ state: "locked", agent: "locked", doneCount: 0 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    },
  });
  assert.equal(code, 2, `stderr=${err.join("")}`);
  assert.ok(err.join("").includes("live tapin stack already exists"), err.join(""));
  assert.equal(out.join(""), "");
});

test("tapin start when the gate child dies before ready -> exit 1, names gate, run dir cleaned", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-start-"));
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const code = await startRun(["--site", "example", "--home", home], {
    env: {},
    io: { stdout: (text) => out.push(text), stderr: (text) => err.push(text) },
    logger: createLogger({ sink: () => {} }),
    gateMain: path.join(home, "no-such-gate.mjs"),
    readyTimeoutMs: 5000,
    closeTimeoutMs: 500,
    shutdownWaitMs: 500,
    pairPollMs: 20,
  });
  const stdout = out.join("");
  const stderr = err.join("");
  assert.equal(code, 1, `stderr=${stderr}`);
  assert.ok(stderr.includes("stack stopped"), stderr);
  assert.ok(stderr.includes("gate"), stderr);
  assert.ok(!stdout.includes("READY"), stdout);
  assert.deepEqual(await readdir(path.join(home, "run")), []);
});

test("tapin start (unit, fake children): READY pair_link_file on stdout, signal -> exit 0", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-start-"));
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "tapin-childstate-"));
  const prev = process.env.FAKE_CHILD_STATE;
  process.env.FAKE_CHILD_STATE = stateDir;
  t.after(async () => {
    if (prev === undefined) delete process.env.FAKE_CHILD_STATE;
    else process.env.FAKE_CHILD_STATE = prev;
    await killStackIfRunning(home);
  });
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  /** @type {string[]} */
  const logs = [];
  /** @type {Record<string, () => void>} */
  const handlers = {};
  const codePromise = startRun(["--site", "example", "--home", home, "--pair-fragment", "myapp"], {
    env: {},
    io: { stdout: (text) => out.push(text), stderr: (text) => err.push(text) },
    logger: createLogger({ level: "debug", sink: (line) => logs.push(line) }),
    spawn: realSpawn,
    gateMain: GATE_FAKE,
    uiMain: UI_FAKE,
    rng: testRng(),
    readyTimeoutMs: 5000,
    closeTimeoutMs: 800,
    shutdownWaitMs: 1500,
    pairPollMs: 20,
    pairWindowMs: 60000,
    signals: ["SIGTERM"],
    onSignal: (sig, fn) => {
      handlers[sig] = fn;
    },
    offSignal: () => {},
  });
  // READY is printed before the signal: poll briefly
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !out.some((l) => l.startsWith("READY pair_link_file="))) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const ready = out.find((l) => l.startsWith("READY pair_link_file="));
  assert.ok(ready !== undefined, `no READY; out=${out} err=${err}`);
  assert.equal(ready, `READY pair_link_file=${path.join(home, "run", "pair_link.txt")}\n`);
  // the pair fragment from the flag is in the link file, the link itself is not printed
  const { readFile } = await import("node:fs/promises");
  const link = await readFile(path.join(home, "run", "pair_link.txt"), "utf8");
  assert.ok(link.includes("#myapp"), link);
  assert.ok(!out.join("").includes("?k="), "the link value must never be printed");
  assert.ok(!err.join("").includes("?k="));
  handlers.SIGTERM();
  assert.equal(await codePromise, 0);
  assert.deepEqual(await readdir(path.join(home, "run")), []);
});
