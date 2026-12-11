/**
 * Regression test for the UI entry point when the supervisor is killed (SIGKILL closes the read
 * end of our pipes). The gate had this bug (W6b/R2-2): the first shutdown write throws EPIPE, the
 * error path writes to the same dead pipe and the process spins. The UI must instead exit cleanly.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { makeBoot, realSleep, startStubGate, tempVaultDir } from "./helpers.mjs";

const MAIN = fileURLToPath(new URL("../../src/ui/main.mjs", import.meta.url));

/** @param {() => boolean} predicate @param {number} [timeoutMs] @returns {Promise<void>} */
async function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out");
    await realSleep(10);
  }
}

test("main: a dead stdout pipe still ends in a clean exit, not a spin", async (t) => {
  const gate = await startStubGate();
  const dir = tempVaultDir();
  const child = spawn(process.execPath, [MAIN], { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  child.stdout?.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stdout?.on("error", () => {});
  child.stderr?.on("data", () => {});
  child.stderr?.on("error", () => {});
  t.after(() => {
    child.kill();
    return gate.close().then(() => fs.rmSync(dir, { recursive: true, force: true }));
  });
  child.stdin?.write(`${JSON.stringify(makeBoot({ gatePort: gate.port, vaultDir: dir }))}\n`);
  await waitFor(() => stdout.includes("\n"));
  // Simulate the supervisor's death: the read ends go away while the child keeps running.
  child.stdout?.destroy();
  child.stderr?.destroy();
  const pieced = new Promise((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  const started = Date.now();
  child.stdin?.end();
  const exited = await Promise.race([pieced, realSleep(3000).then(() => null)]);
  assert.ok(exited, "the UI child must exit after its pipes are gone");
  assert.equal(/** @type {{ code: number | null }} */ (exited).code, 0);
  assert.ok(Date.now() - started < 3000);
});
