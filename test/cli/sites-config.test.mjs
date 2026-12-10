import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { spawnCli } from "./cli-harness.mjs";

const SITES_OK = fileURLToPath(new URL("../fixtures/sites/ok", import.meta.url));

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

test("tapin sites lists registry ids/labels/login hosts from the package sites dir", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-sites-"));
  const res = await runCli(["sites", "--home", home]);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /^id\tlabel\tlogin_host\tlogin_url\n/);
  assert.match(res.stdout, /example\tExample\texample\.com\thttps:\/\/example\.com\/login/);
  assert.match(res.stdout, /github\tGitHub\tgithub\.com\thttps:\/\/github\.com\/login/);
});

test("tapin sites honours TAPIN_SITES_DIR (real loadConfig env layer)", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-sites-"));
  const res = await runCli(["sites", "--home", home], { TAPIN_SITES_DIR: SITES_OK });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /alpha\tAlpha\talpha\.example\.com/);
  assert.match(res.stdout, /beta\tBeta\tbeta\.test/);
  assert.ok(!res.stdout.includes("github"));
});

test("tapin sites --config <missing> -> exit 2 with path", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-sites-"));
  const missing = path.join(home, "nope.json");
  const res = await runCli(["sites", "--config", missing, "--home", home]);
  assert.equal(res.code, 2);
  assert.ok(res.stderr.includes(missing), res.stderr);
});

test("tapin config prints the effective config, secrets-free, honours flags/env/home", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-cfg-"));
  const res = await runCli([
    "config",
    "--home",
    home,
    "--pair-fragment",
    "myapp",
    "--engine",
    "chromium",
  ]);
  assert.equal(res.code, 0, res.stderr);
  const cfg = JSON.parse(res.stdout);
  assert.equal(cfg.home, path.resolve(home));
  assert.equal(cfg.engine, "chromium");
  assert.equal(cfg.ui.pairFragment, "myapp");
  assert.equal(cfg.ui.port, 9341);
  assert.equal(res.stderr, "");
  // no secret-shaped values in the output
  assert.ok(!/token|cookie|secret|password/i.test(res.stdout.replace(/agentTokenFile/g, "")));
});

test("tapin config applies the env layer (TAPIN_UI_PORT) and file (TAPIN_CONFIG)", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-cfg-"));
  const res = await runCli(["config", "--home", home], { TAPIN_UI_PORT: "12345" });
  assert.equal(res.code, 0);
  assert.equal(JSON.parse(res.stdout).ui.port, 12345);
  const cfgFile = path.join(home, "c.json");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(cfgFile, JSON.stringify({ locale: "he", ui: { pairWindowMin: 3 } }));
  const res2 = await runCli(["config", "--home", home], { TAPIN_CONFIG: cfgFile });
  assert.equal(res2.code, 0, res2.stderr);
  const cfg2 = JSON.parse(res2.stdout);
  assert.equal(cfg2.locale, "he");
  assert.equal(cfg2.ui.pairWindowMin, 3);
});

test("tapin config --unsafe-credential-access prints the loud SECURITY WARNING on stderr", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-cfg-"));
  const res = await runCli(["config", "--home", home, "--unsafe-credential-access"]);
  assert.equal(res.code, 0);
  assert.match(res.stderr, /SECURITY WARNING: unsafeCredentialAccess ON/);
  assert.equal(JSON.parse(res.stdout).agent.unsafeCredentialAccess, true);
});

test("tapin config --schema prints the key/env/flag summary incl. pairFragment", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-cfg-"));
  const res = await runCli(["config", "--schema", "--home", home]);
  assert.equal(res.code, 0, res.stderr);
  assert.ok(res.stdout.includes("ui.pairFragment"));
  assert.ok(res.stdout.includes("TAPIN_UI_PAIR_FRAGMENT"));
  assert.ok(res.stdout.includes("--pair-fragment"));
});

test("tapin config --config <invalid> -> exit 2 naming the file", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-cfg-"));
  const bad = path.join(home, "bad.json");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(bad, JSON.stringify({ ui: { pairFragment: "bad/frag" } }));
  const res = await runCli(["config", "--config", bad, "--home", home]);
  assert.equal(res.code, 2);
  assert.ok(res.stderr.includes("CONFIG_ERROR"), res.stderr);
  assert.ok(res.stderr.includes("ui.pairFragment"), res.stderr);
});
