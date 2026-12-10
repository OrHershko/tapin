import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { TOKENS, makeConfig, removeDir, request, tempDir } from "./support.mjs";

const MAIN = fileURLToPath(new URL("../../src/gate/main.mjs", import.meta.url));

/**
 * @returns {import("node:child_process").ChildProcessWithoutNullStreams}
 */
function spawnMain() {
  return /** @type {import("node:child_process").ChildProcessWithoutNullStreams} */ (
    spawn(process.execPath, [MAIN], { stdio: ["pipe", "pipe", "pipe"] })
  );
}

/**
 * @param {string} line
 * @returns {Promise<{ code: number | null, stdout: string[], stderr: string[] }>}
 */
function runToExit(line) {
  return new Promise((resolve, reject) => {
    const child = spawnMain();
    /** @type {string[]} */
    const stdout = [];
    /** @type {string[]} */
    const stderr = [];
    readline.createInterface({ input: child.stdout }).on("line", (entry) => stdout.push(entry));
    readline.createInterface({ input: child.stderr }).on("line", (entry) => stderr.push(entry));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("main.mjs did not exit in time"));
    }, 15000);
    child.on("error", reject);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(line);
  });
}

test("an invalid boot line exits 2, prints no ready event and logs one JSON error", async () => {
  const result = await runToExit('{"role":"gate"}\n');
  assert.equal(result.code, 2);
  assert.deepEqual(result.stdout, []);
  assert.equal(result.stderr.length >= 1, true);
  for (const line of result.stderr) {
    const record = JSON.parse(line);
    assert.equal(typeof record.msg, "string");
    assert.equal(typeof record.level, "string");
  }
});

test("stdin EOF before the boot line exits 2", async () => {
  const result = await runToExit("");
  assert.equal(result.code, 2);
  assert.deepEqual(result.stdout, []);
});

test("valid boot prints ready, binds 127.0.0.1, and stdin EOF prints stopped + exits 0", async (t) => {
  const home = tempDir();
  t.after(() => removeDir(home));
  const boot = {
    role: "gate",
    config: makeConfig({ home }),
    secrets: { ...TOKENS },
    sites: ["alpha", "beta"],
    startSite: "alpha",
    vaultDir: path.join(home, "vault"),
    outDir: path.join(home, "out"),
  };
  const child = spawnMain();
  /** @type {string[]} */
  const stdout = [];
  /** @type {string[]} */
  const stderr = [];
  readline.createInterface({ input: child.stdout }).on("line", (entry) => stdout.push(entry));
  readline.createInterface({ input: child.stderr }).on("line", (entry) => stderr.push(entry));
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  child.stdin.write(`${JSON.stringify(boot)}\n`);

  const ready = await waitForLine(stdout, (line) => JSON.parse(line).event === "ready");
  assert.equal(ready.length, 1, "ready is the first and only event so far");
  const readyEvent = JSON.parse(ready[0]);
  assert.equal(typeof readyEvent.port, "number");
  assert.ok(readyEvent.port > 0);

  const response = await request(readyEvent.port, `/${"f".repeat(48)}/status`);
  assert.equal(response.status, 404);
  assert.equal(response.text, "not found");
  const status = await request(readyEvent.port, `/${TOKENS.phoneToken}/status`);
  assert.equal(status.status, 200);
  assert.equal(/** @type {Record<string, unknown>} */ (status.json()).state, "locked");

  child.stdin.end();
  const exited = await waitForExit(child);
  assert.equal(exited, 0);
  const stopped = stdout
    .map((line) => JSON.parse(line))
    .filter((event) => event.event === "stopped");
  assert.deepEqual(stopped, [{ event: "stopped", reason: "supervisor gone" }]);
  for (const line of stdout) JSON.parse(line);
  for (const line of stderr) JSON.parse(line);
});

/**
 * @param {string[]} lines
 * @param {(line: string) => boolean} predicate
 * @returns {Promise<string[]>}
 */
function waitForLine(lines, predicate) {
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      const index = lines.findIndex(predicate);
      if (index === -1) return;
      clearInterval(timer);
      resolve(lines.slice(0, index + 1));
    }, 10);
    setTimeout(() => {
      clearInterval(timer);
      reject(new Error(`line not seen; got ${JSON.stringify(lines)}`));
    }, 15000).unref();
  });
}

/**
 * @param {import("node:child_process").ChildProcessWithoutNullStreams} child
 * @returns {Promise<number | null>}
 */
function waitForExit(child) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve) => child.on("exit", (code) => resolve(code)));
}
