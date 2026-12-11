import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createFakeAgent } from "../mcp/fake-agent.mjs";
import { makeStack, spawnCli } from "./cli-harness.mjs";

/**
 * CLI wiring to the REAL loadConfig (flags > env > file): every command must honour
 * `--config` / `TAPIN_CONFIG` / `<home>/config.json`, and a bad config file or env must
 * exit 2 with the ConfigError message and path (it used to be silently ignored).
 */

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

test("status --config <missing file> exits 2 with the ConfigError message and path", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-wire-"));
  const missing = path.join(home, "nope.json");
  const res = await runCli(["status", "--config", missing, "--home", home]);
  assert.equal(res.code, 2, `expected exit 2, stderr=${res.stderr}`);
  assert.ok(res.stderr.includes("not found"), res.stderr);
  assert.ok(res.stderr.includes(missing), `stderr must name the path: ${res.stderr}`);
  assert.ok(res.stderr.includes("CONFIG_ERROR"), res.stderr);
});

test("status --config <invalid json> exits 2 naming the file", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-wire-"));
  const bad = path.join(home, "bad.json");
  await writeFile(bad, "{ oops");
  const res = await runCli(["status", "--config", bad, "--home", home]);
  assert.equal(res.code, 2, `stderr=${res.stderr}`);
  assert.ok(res.stderr.includes("not valid JSON"), res.stderr);
  assert.ok(res.stderr.includes(bad), res.stderr);
});

test("status --config <unknown key> exits 2 naming key and file", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-wire-"));
  const bad = path.join(home, "unknown.json");
  await writeFile(bad, JSON.stringify({ ui: { nope: 1 } }));
  const res = await runCli(["status", "--config", bad, "--home", home]);
  assert.equal(res.code, 2, `stderr=${res.stderr}`);
  assert.ok(res.stderr.includes("unknown config key"), res.stderr);
  assert.ok(res.stderr.includes("ui.nope"), res.stderr);
  assert.ok(res.stderr.includes(bad), res.stderr);
});

test("TAPIN_CONFIG env selects the config file; a bad one exits 2", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-wire-"));
  const missing = path.join(home, "env-missing.json");
  const res = await runCli(["status", "--home", home], { TAPIN_CONFIG: missing });
  assert.equal(res.code, 2, `stderr=${res.stderr}`);
  assert.ok(res.stderr.includes(missing), res.stderr);
});

test("wait --event done --config <missing> exits 2 as well", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-wire-"));
  const missing = path.join(home, "nope.json");
  const res = await runCli(["wait", "--event", "done", "--config", missing, "--home", home]);
  assert.equal(res.code, 2, `stderr=${res.stderr}`);
  assert.ok(res.stderr.includes(missing), res.stderr);
});

test("close --config <missing> exits 2 as well", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-wire-"));
  const res = await runCli(["close", "--config", path.join(home, "nope.json"), "--home", home]);
  assert.equal(res.code, 2, `stderr=${res.stderr}`);
});

test("home from the config file is honoured: <default home>/config.json {home: B} finds the stack in B", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home: homeB } = await makeStack(t, agent);
  const xdg = await mkdtemp(path.join(os.tmpdir(), "tapin-wire-"));
  const defaultHomeDir = path.join(xdg, "tapin"); // <state-dir>/tapin is the default home
  await mkdir(defaultHomeDir, { recursive: true });
  await writeFile(path.join(defaultHomeDir, "config.json"), JSON.stringify({ home: homeB }));
  // XDG is POSIX-only; Windows reads %LOCALAPPDATA%/tapin.
  const stateEnv = process.platform === "win32" ? { LOCALAPPDATA: xdg } : { XDG_STATE_HOME: xdg };
  const res = await runCli(["status"], stateEnv);
  assert.equal(res.code, 0, `expected the stack in ${homeB} to be found, stderr=${res.stderr}`);
  assert.equal(JSON.parse(res.stdout).state, "locked");
});

test("--config file with a home key redirects the stack lookup (file beats default home)", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home: homeB } = await makeStack(t, agent);
  const dir = await mkdtemp(path.join(os.tmpdir(), "tapin-wire-"));
  const cfg = path.join(dir, "c.json");
  await writeFile(cfg, JSON.stringify({ home: homeB }));
  const res = await runCli(["status", "--config", cfg]);
  assert.equal(res.code, 0, `stderr=${res.stderr}`);
  assert.equal(JSON.parse(res.stdout).state, "locked");
});

test("explicit --home wins over the config file home", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home: homeB } = await makeStack(t, agent);
  const dir = await mkdtemp(path.join(os.tmpdir(), "tapin-wire-"));
  const cfg = path.join(dir, "c.json");
  await writeFile(cfg, JSON.stringify({ home: homeB }));
  const emptyHome = await mkdtemp(path.join(os.tmpdir(), "tapin-wire-"));
  const res = await runCli(["status", "--config", cfg, "--home", emptyHome]);
  assert.equal(res.code, 4, `stderr=${res.stderr}`);
  assert.ok(res.stderr.includes("no running stack"), res.stderr);
});

test("env layer applies inside a command: TAPIN_UI_PORT=abc fails with exit 2", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-wire-"));
  const res = await runCli(["status", "--home", home], { TAPIN_UI_PORT: "abc" });
  assert.equal(res.code, 2, `stderr=${res.stderr}`);
  assert.ok(res.stderr.includes("TAPIN_UI_PORT"), res.stderr);
});

test("mcp --config <missing> exits 2 instead of running the server", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-wire-"));
  const res = await runCli(["mcp", "--config", path.join(home, "nope.json"), "--home", home]);
  assert.equal(res.code, 2, `stderr=${res.stderr}`);
  assert.ok(res.stderr.includes("not found"), res.stderr);
});

test("config file in <default home>/config.json is picked up without --config", async (t) => {
  const agent = createFakeAgent();
  await agent.listen();
  t.after(() => agent.close());
  const { home: homeB } = await makeStack(t, agent);
  const xdg = await mkdtemp(path.join(os.tmpdir(), "tapin-wire-"));
  const defaultHomeDir = path.join(xdg, "tapin");
  await mkdir(defaultHomeDir, { recursive: true });
  await writeFile(path.join(defaultHomeDir, "config.json"), JSON.stringify({ home: homeB }));
  const stateEnv = process.platform === "win32" ? { LOCALAPPDATA: xdg } : { XDG_STATE_HOME: xdg };
  const res = await runCli(["status"], stateEnv);
  assert.equal(res.code, 0, `stderr=${res.stderr}`);
});
