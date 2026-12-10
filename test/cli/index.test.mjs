import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { spawnCli } from "./cli-harness.mjs";

/**
 * @param {string[]} args
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
 */
async function runCli(args) {
  const handle = spawnCli(args);
  handle.end();
  const { code } = await handle.exited;
  return { code, stdout: handle.stdoutText(), stderr: handle.stderrText() };
}

test("--version / -v print the version and exit 0", async () => {
  for (const flag of ["--version", "-v"]) {
    const res = await runCli([flag]);
    assert.equal(res.code, 0);
    assert.equal(res.stdout, "tapin 0.1.0-dev\n");
  }
});

test("--help prints usage and exits 0", async () => {
  const res = await runCli(["--help"]);
  assert.equal(res.code, 0);
  assert.ok(res.stdout.startsWith("usage: tapin <command>"));
  assert.ok(res.stdout.includes("mcp"));
});

test("no command or unknown command -> usage on stderr, exit 2", async () => {
  for (const args of [[], ["frobnicate"]]) {
    const res = await runCli(args);
    assert.equal(res.code, 2);
    assert.ok(res.stderr.startsWith("usage: tapin <command>"));
  }
});

test("status/wait/close without a running stack -> exit 4", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-empty-"));
  for (const args of [
    ["status", "--home", home],
    ["close", "--home", home],
    ["wait", "--event", "done", "--home", home],
  ]) {
    const res = await runCli(args);
    assert.equal(res.code, 4, `${args.join(" ")} -> 4`);
    assert.ok(res.stderr.includes("no running stack"));
    assert.ok(res.stderr.includes(path.join(home, "run", "stack.json")));
  }
});

test("usage errors -> exit 2 (bad event, bad timeout, unknown option, stray argument)", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-empty-"));
  const cases = [
    ["wait", "--home", home],
    ["wait", "--event", "nope", "--home", home],
    ["wait", "--event", "done", "--timeout", "0", "--home", home],
    ["wait", "--event", "done", "--timeout", "abc", "--home", home],
    ["status", "--home", home, "--bogus"],
    ["status", "--home", home, "extra"],
    ["close", "--home"],
  ];
  for (const args of cases) {
    const res = await runCli(args);
    assert.equal(res.code, 2, `${args.join(" ")} -> 2 (stderr: ${res.stderr.split("\n")[0]})`);
    assert.ok(res.stderr.includes("usage:"));
  }
});
