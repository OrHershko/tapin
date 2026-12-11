/**
 * Supervisor SIGKILL test (PLAN §5.7 / I7, task W6b item 1d).
 *
 * Starts the real stack (supervisor + gate child + UI child via `stack-driver.mjs`), then
 * `kill -9`s the supervisor. A SIGKILLed supervisor can run no cleanup code at all (it has
 * no `process.on("exit")` handler), so the only guarantee the protocol can give is:
 * stdin EOF on the children makes them shut down and exit, which frees the gate port. The
 * run files (`stack.json`, `agent.token`, `pair_link.txt`) physically remain behind after a
 * SIGKILL; they are stale (dead pid), which is exactly what `readStackFile` checks before a
 * later `tapin start` replaces them — asserted here.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { readStackFile } from "../../src/run/stack-file.mjs";
import { removeDir, tempDir } from "../gate/support.mjs";

const DRIVER = fileURLToPath(new URL("./stack-driver.mjs", import.meta.url));

/**
 * @param {number} pid
 * @returns {boolean} True while the pid exists.
 */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === "EPERM";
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
 * @param {number[]} pids
 * @param {number} ms
 * @returns {Promise<number[]>} The pids still alive after the deadline.
 */
async function waitGone(pids, ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    const remaining = pids.filter(alive);
    if (remaining.length === 0 || Date.now() >= deadline) return remaining;
    await wait(50);
  }
}

/**
 * @param {number} port
 * @returns {Promise<boolean>} True when nothing accepts on 127.0.0.1:port.
 */
function portFree(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(true));
  });
}

/**
 * A dead pid does not guarantee the kernel finished releasing its listening socket; on
 * Windows the close becomes visible a moment later. Poll instead of sampling once.
 *
 * @param {number} port
 * @param {number} ms
 * @returns {Promise<boolean>} True when the port is free before the deadline.
 */
async function waitPortFree(port, ms) {
  const deadline = Date.now() + ms;
  while (!(await portFree(port)) && Date.now() < deadline) await wait(50);
  return portFree(port);
}

test("SIGKILL of the supervisor: both children exit within 3 s, the gate port is freed, the run files are stale", async (t) => {
  const home = tempDir();
  t.after(() => removeDir(home));
  const driver = spawn(process.execPath, [DRIVER, home], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => {
    if (driver.exitCode === null && driver.signalCode === null) driver.kill("SIGKILL");
  });
  /** @type {string[]} */
  const lines = [];
  readline.createInterface({ input: driver.stdout }).on("line", (line) => lines.push(line));

  const readyDeadline = Date.now() + 30000;
  while (!(
    lines.some((line) => line.startsWith("READY")) &&
    lines.some((line) => line.startsWith("CHILDREN"))
  )) {
    if (driver.exitCode !== null || driver.signalCode !== null) {
      assert.fail(`supervisor driver exited before READY: ${lines.join(" | ")}`);
    }
    if (Date.now() > readyDeadline) assert.fail(`no READY line: ${lines.join(" | ")}`);
    await wait(50);
  }
  const childrenLine = lines.find((line) => line.startsWith("CHILDREN"));
  assert.ok(childrenLine !== undefined, "the driver prints a CHILDREN line after READY");
  const children = childrenLine.slice("CHILDREN ".length).split(" ").map(Number);
  assert.equal(children.length, 2, "gate + ui children");
  const stack = JSON.parse(fs.readFileSync(path.join(home, "run", "stack.json"), "utf8"));
  const gatePort = /** @type {number} */ (stack.agentPort);
  assert.ok(children.every(alive), "both children run before the kill");
  assert.equal(await portFree(gatePort), false, "the gate port is bound while the stack runs");

  // SIGKILL: no signal handler, no exit handler, no cleanup can run in the supervisor.
  const supervisorPid = driver.pid;
  assert.ok(supervisorPid !== undefined, "the driver process has a pid");
  process.kill(supervisorPid, "SIGKILL");
  const remaining = await waitGone(children, 3000);
  assert.deepEqual(
    remaining,
    [],
    `children still alive 3 s after the supervisor was killed: ${remaining}`,
  );
  assert.equal(await waitPortFree(gatePort, 3000), true, "the gate port must be free");

  // The supervisor died before it could remove anything: the run files remain, but they are
  // stale (dead pid), which is what a later `tapin start` checks before replacing them.
  const runDir = path.join(home, "run");
  assert.ok(fs.existsSync(path.join(runDir, "stack.json")), "SIGKILL leaves stack.json behind");
  assert.ok(fs.existsSync(path.join(runDir, "agent.token")), "SIGKILL leaves agent.token behind");
  assert.ok(
    fs.existsSync(path.join(runDir, "pair_link.txt")),
    "SIGKILL leaves pair_link.txt behind",
  );
  assert.equal(
    await readStackFile(home),
    null,
    "the leftover stack.json must read as stale (dead pid) so a later tapin start proceeds",
  );
});
