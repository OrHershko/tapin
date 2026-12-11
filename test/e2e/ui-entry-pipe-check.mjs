/**
 * Manual probe for task W6b item 1(c): does the UI child entry (`src/ui/main.mjs`) survive a
 * killed supervisor the same way the gate does? This script is NOT part of `npm test` — the
 * UI entry is owned by another worker, so this only reports behaviour, it does not fix it.
 *
 * It spawns the real `src/ui/main.mjs` with a valid boot message, waits for `ready`, then
 * destroys the parent's read ends of the child's stdout/stderr (exactly what a SIGKILLed
 * supervisor leaves behind) and closes stdin. It prints whether the child exited within
 * 2 s, its exit code, and the utime growth over 300 ms (Linux).
 *
 * Usage: node test/e2e/ui-entry-pipe-check.mjs
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import { makeConfig, tempDir, removeDir, TOKENS } from "../gate/support.mjs";

const UI_MAIN = fileURLToPath(new URL("../../src/ui/main.mjs", import.meta.url));

/** @param {number | undefined} pid @returns {number | null} */
function readUtime(pid) {
  if (process.platform !== "linux" || pid === undefined) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[11]);
  } catch {
    return null;
  }
}

/** @param {number} ms @returns {Promise<void>} */
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const home = tempDir();
try {
  const boot = {
    role: "ui",
    config: makeConfig({ home }),
    secrets: { phoneToken: TOKENS.phoneToken, pairKey: "c3".repeat(24) },
    gatePort: 9340,
    vaultDir: path.join(home, "vault"),
    uiHosts: ["127.0.0.1:9341"],
    siteLabels: { alpha: "Alpha" },
  };
  const child = spawn(process.execPath, [UI_MAIN], { stdio: ["pipe", "pipe", "pipe"] });
  /** @type {string[]} */
  const stdout = [];
  readline.createInterface({ input: child.stdout }).on("line", (line) => stdout.push(line));
  child.stdin.write(`${JSON.stringify(boot)}\n`);

  const deadline = Date.now() + 15000;
  while (!stdout.some((line) => line.includes('"ready"'))) {
    if (child.exitCode !== null) throw new Error(`ui exited before ready: ${stdout.join(" | ")}`);
    if (Date.now() > deadline) throw new Error(`no ready line: ${stdout.join(" | ")}`);
    await wait(50);
  }
  console.log(`ui ready: ${stdout.find((line) => line.includes('"ready"'))}`);

  child.stdout.destroy();
  child.stderr.destroy();
  const started = Date.now();
  child.stdin.end();
  const utimeBefore = readUtime(child.pid);
  await wait(300);
  const utimeAfter = readUtime(child.pid);
  const exit = await new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
      return;
    }
    const timer = setTimeout(() => resolve(`STILL RUNNING after 2000 ms`), 2000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  const elapsed = Date.now() - started;
  const delta = utimeBefore !== null && utimeAfter !== null ? utimeAfter - utimeBefore : null;
  console.log(
    `exit=${String(exit)} after ${elapsed} ms | utime delta over 300 ms: ${delta === null ? "n/a (exited)" : `${delta} ticks`} | spinning: ${delta !== null && delta >= 20}`,
  );
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
} finally {
  removeDir(home);
}
