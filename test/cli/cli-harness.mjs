/**
 * Shared spawn harness for CLI tests: runs `node src/cli/index.mjs ...` as a real subprocess
 * and collects stdout (line-delimited JSON for the mcp command) / stderr / exit code.
 * Also provides makeStack(): a temp home with run/stack.json pointing at a fake agent.
 *
 * Not a test file (does not match *.test.mjs).
 */

import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { writeStackFile } from "../../src/run/stack-file.mjs";

/** Absolute path of the CLI entry point. */
export const CLI_PATH = fileURLToPath(new URL("../../src/cli/index.mjs", import.meta.url));
/**
 * A live process whose basename starts with "tapin-", so the stack liveness identity check
 * treats it as the recorded supervisor. It answers nothing itself; the fake agent does.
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
  const supervisor = spawn(process.execPath, [SUPERVISOR_STUB], {
    stdio: ["pipe", "ignore", "ignore"],
  });
  t.after(() => {
    try {
      supervisor.kill("SIGKILL");
    } catch {
      // already gone
    }
  });
  if (supervisor.pid === undefined) throw new Error("supervisor stub has no pid");
  await writeStackFile(home, {
    pid: supervisor.pid,
    agentPort: agent.port,
    agentTokenFile: tokenFile,
    startedAt: new Date().toISOString(),
  });
  return { home, tokenFile, pid: supervisor.pid };
}
