/**
 * Shared spawn harness for CLI tests: runs `node src/cli/index.mjs ...` as a real subprocess
 * and collects stdout (line-delimited JSON for the mcp command) / stderr / exit code.
 * Also provides makeStack(): a temp home with run/stack.json pointing at a fake agent.
 *
 * Not a test file (does not match *.test.mjs).
 */

import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { writeStackFile } from "../../src/run/stack-file.mjs";
import { processStartTime } from "../../src/run/stack-probe.mjs";

/** Absolute path of the CLI entry point. */
export const CLI_PATH = fileURLToPath(new URL("../../src/cli/index.mjs", import.meta.url));
/**
 * A live process that the stack liveness identity check treats as the recorded supervisor:
 * it is spawned from a copy whose path ends in `src/run/supervisor.mjs` (F6 matches the
 * script at argv[1], not a "tapin-" basename). It answers nothing itself; the fake agent does.
 */
const SUPERVISOR_STUB = fileURLToPath(
  new URL("../fixtures/tapin-supervisor-stub.mjs", import.meta.url),
);

/**
 * @typedef {object} CliHandle
 * @property {import("node:child_process").ChildProcess} child
 * @property {Array<Record<string, any>>} lines Parsed stdout lines (mcp command).
 * @property {string[]} rawLines All stdout lines, parsed or not.
 * @property {Promise<{ code: number | null, signal: string | null }>} exited
 * @property {(text: string) => void} write stdin write.
 * @property {() => void} end close stdin.
 * @property {() => string} stdoutText
 * @property {() => string} stderrText
 */

/**
 * @param {string[]} args
 * @param {object} [opts]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @returns {CliHandle}
 */
export function spawnCli(args, opts = {}) {
  const child = spawn(process.execPath, [CLI_PATH, ...args], {
    env: { ...process.env, ...opts.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  let pending = "";
  /** @type {Array<Record<string, any>>} */
  const lines = [];
  /** @type {string[]} */
  const rawLines = [];
  child.stdout.on("data", (chunk) => {
    out += chunk;
    pending += chunk;
    let idx = pending.indexOf("\n");
    while (idx !== -1) {
      const line = pending.slice(0, idx);
      pending = pending.slice(idx + 1);
      if (line.trim()) {
        rawLines.push(line);
        try {
          lines.push(JSON.parse(line));
        } catch {
          // not JSON (e.g. usage text of a non-mcp command): kept in rawLines only
        }
      }
      idx = pending.indexOf("\n");
    }
  });
  child.stderr.on("data", (chunk) => {
    err += chunk;
  });
  const exited = new Promise((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
  return {
    child,
    lines,
    rawLines,
    exited,
    write: (text) => child.stdin.write(text),
    end: () => child.stdin.end(),
    stdoutText: () => out,
    stderrText: () => err,
  };
}

/**
 * @param {CliHandle} handle
 * @param {(line: Record<string, any>) => boolean} pred
 * @param {number} [ms]
 * @returns {Promise<Record<string, any>>}
 */
export async function waitLine(handle, pred, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const found = handle.lines.find(pred);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`no matching stdout line; stdout=${handle.stdoutText()}`);
}

/**
 * Create a temp home whose run/stack.json points at the fake agent. The recorded pid is a
 * spawned tapin-looking supervisor stub (killed when the test ends).
 *
 * @param {import("node:test").TestContext} t
 * @param {import("../mcp/fake-agent.mjs").FakeAgent} agent
 * @returns {Promise<{ home: string, tokenFile: string, pid: number }>}
 */
export async function makeStack(t, agent) {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-cli-"));
  const tokenFile = path.join(home, "agent.token");
  await writeFile(tokenFile, `${agent.token}\n`, { mode: 0o600 });
  // Spawn the stub from a copy whose argv[1] ends in src/run/supervisor.mjs, the script the
  // F6 identity matcher accepts.
  const stubDir = path.join(home, "stub", "src", "run");
  await mkdir(stubDir, { recursive: true });
  const stub = path.join(stubDir, "supervisor.mjs");
  await copyFile(SUPERVISOR_STUB, stub);
  const supervisor = spawn(process.execPath, [stub], {
    stdio: ["pipe", "ignore", "ignore"],
  });
  if (supervisor.pid === undefined) throw new Error("supervisor stub has no pid");
  const pidStart = processStartTime(supervisor.pid);
  // A real supervisor removes the run record when the gate closes. The fake agent only sets
  // state.closed, so this test-side watcher performs the supervisor's cleanup (F1 close
  // waits for the record to disappear before it reports success).
  let cleaned = false;
  const watcher = setInterval(() => {
    if (!agent.state.closed || cleaned) return;
    cleaned = true;
    void rm(path.join(home, "run", "stack.json"), { force: true });
    void rm(tokenFile, { force: true });
  }, 10);
  t.after(() => {
    clearInterval(watcher);
    try {
      supervisor.kill("SIGKILL");
    } catch {
      // already gone
    }
  });
  await writeStackFile(home, {
    pid: supervisor.pid,
    ...(pidStart === null ? {} : { pidStart }),
    agentPort: agent.port,
    agentTokenFile: tokenFile,
    startedAt: new Date().toISOString(),
  });
  return { home, tokenFile, pid: supervisor.pid };
}
