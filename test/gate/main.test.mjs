import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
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

  const ready = await waitForLine(stdout, (line) => JSON.parse(line).event === "ready", stderr);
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
  const stopStarted = Date.now();
  const exited = await waitForExit(child);
  assert.equal(exited, 0);
  assert.ok(
    Date.now() - stopStarted < 2000,
    `stdin EOF alone must stop the gate within 2 s (took ${Date.now() - stopStarted} ms)`,
  );
  const stopped = stdout
    .map((line) => JSON.parse(line))
    .filter((event) => event.event === "stopped");
  assert.deepEqual(stopped, [{ event: "stopped", reason: "supervisor gone" }]);
  for (const line of stdout) JSON.parse(line);
  for (const line of stderr) JSON.parse(line);
});

/**
 * Exactly what a SIGKILLed supervisor leaves behind: stdin EOF plus the read ends of the
 * child's stdout/stderr pipes destroyed, so the first log/event write fails with EPIPE.
 * The gate must still exit within 2 s, must not spin on the broken pipe, and must release
 * its port (a later `tapin start` must not hit EADDRINUSE).
 */
test("broken stdout/stderr pipes (killed supervisor) still exit within 2 s without spinning", async (t) => {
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
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  /** @type {string[]} */
  const stdout = [];
  readline.createInterface({ input: child.stdout }).on("line", (entry) => stdout.push(entry));
  child.stdin.write(`${JSON.stringify(boot)}\n`);
  const ready = await waitForLine(stdout, (line) => JSON.parse(line).event === "ready");
  const port = /** @type {number} */ (JSON.parse(ready[0]).port);

  // Destroy the parent's read ends: the child's next write to stdout/stderr gets EPIPE.
  child.stdout.destroy();
  child.stderr.destroy();
  const started = Date.now();
  child.stdin.end();
  const utimeBefore = readUtime(child.pid);
  await wait(300);
  const utimeAfter = readUtime(child.pid);
  const code = await waitForExitWithin(child, 2000);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, `gate must exit within 2 s of stdin EOF (took ${elapsed} ms)`);
  assert.equal(code, 0, "a dead supervisor is a clean stop, not a runtime failure");
  if (utimeBefore !== null && utimeAfter !== null) {
    assert.ok(
      utimeAfter - utimeBefore < 20,
      `utime grew by ${utimeAfter - utimeBefore} ticks in 300 ms: the EPIPE error path is spinning`,
    );
  }
  await assert.rejects(
    request(port, `/${TOKENS.phoneToken}/status`),
    /ECONNREFUSED/,
    "the port must be released once the gate exits",
  );
});

/**
 * @param {number | undefined} pid
 * @returns {number | null} utime in clock ticks, or null when it cannot be read (non-Linux
 *   or the process already exited, which itself proves it did not spin).
 */
function readUtime(pid) {
  if (process.platform !== "linux" || pid === undefined) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return Number(fields[11]); // field 14 (utime), 0-based after the comm field
  } catch {
    return null;
  }
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {import("node:child_process").ChildProcessWithoutNullStreams} child
 * @param {number} ms
 * @returns {Promise<number | null>}
 */
function waitForExitWithin(child, ms) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`main.mjs still running after ${ms} ms (exitCode=${child.exitCode})`));
    }, ms);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

/**
 * @param {string[]} lines
 * @param {(line: string) => boolean} predicate
 * @param {string[]} [stderr]
 * @returns {Promise<string[]>}
 */
function waitForLine(lines, predicate, stderr = []) {
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      const index = lines.findIndex(predicate);
      if (index === -1) return;
      clearInterval(timer);
      resolve(lines.slice(0, index + 1));
    }, 10);
    setTimeout(() => {
      clearInterval(timer);
      reject(
        new Error(
          `line not seen; stdout=${JSON.stringify(lines)} stderr=${JSON.stringify(stderr)}`,
        ),
      );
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
