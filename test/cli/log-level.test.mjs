/**
 * R2-7: `TAPIN_LOG_LEVEL` must be accepted by every command (the CLI already reads it) and
 * must really change the CLI logger verbosity.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { spawnCli } from "./cli-harness.mjs";

/** @returns {Promise<string>} */
async function tmpHome() {
  return mkdtemp(path.join(os.tmpdir(), "tapin-log-"));
}

/**
 * @param {string} home
 * @param {Record<string, string>} env
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
 */
async function run(home, env) {
  const handle = spawnCli(["sites", "--home", home], { env });
  handle.end();
  const { code } = await handle.exited;
  return { code, stdout: handle.stdoutText(), stderr: handle.stderrText() };
}

test("TAPIN_LOG_LEVEL=debug tapin sites exits 0", async () => {
  const home = await tmpHome();
  const res = await run(home, { TAPIN_LOG_LEVEL: "debug" });
  assert.equal(res.code, 0, res.stderr);
  assert.ok(res.stdout.includes("example"), res.stdout);
});

test("TAPIN_LOG_LEVEL=debug turns on CLI debug lines; the default stays quiet", async () => {
  const home = await tmpHome();
  await mkdir(path.join(home, "run"), { recursive: true });
  await writeFile(path.join(home, "run", "stack.json"), "not json");
  const debug = spawnCli(["status", "--home", home], { env: { TAPIN_LOG_LEVEL: "debug" } });
  debug.end();
  const debugCode = (await debug.exited).code;
  assert.equal(debugCode, 4, debug.stderrText());
  assert.ok(
    debug.stderrText().includes("stack file is not valid JSON"),
    `debug log missing: ${debug.stderrText()}`,
  );
  const quiet = spawnCli(["status", "--home", home], { env: { TAPIN_LOG_LEVEL: "" } });
  quiet.end();
  const quietCode = (await quiet.exited).code;
  assert.equal(quietCode, 4, quiet.stderrText());
  assert.ok(!quiet.stderrText().includes("stack file is not valid JSON"));
});
