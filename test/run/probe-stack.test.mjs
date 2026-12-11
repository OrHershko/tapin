/**
 * R2-3: a stack record whose pid is alive must not be trusted by pid alone.
 *
 * The security property under test: a stranger process that reused the recorded pid, or a
 * stranger HTTP server that took the recorded port, must never receive the agent token.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createLogger } from "../../src/logger.mjs";
import { looksLikeTapinCmdline } from "../../src/run/stack-probe.mjs";
import { readStackFile, stackFilePath, writeStackFile } from "../../src/run/stack-file.mjs";

const TOKEN = "ab".repeat(24);

test("the tapin identity matcher accepts relative and absolute entry paths, not strangers", () => {
  for (const argv of [
    ["node", "src/cli/index.mjs", "start"],
    ["node", "/opt/tapin/src/cli/index.mjs", "start"],
    ["node", "C:\\tapin\\src\\cli\\index.mjs", "start"],
    ["/usr/local/bin/tapin", "start"],
    ["node", "test/fixtures/tapin-supervisor-stub.mjs"],
    // macOS `ps` / Windows CIM return the whole command line as one string.
    ["node.exe  C:\\tapin\\src\\cli\\index.mjs start"],
    ["node.exe C:\\Program Files\\tapin\\src\\cli\\index.mjs start"],
    ['"C:\\tools\\tapin.cmd" start'],
  ]) {
    assert.equal(looksLikeTapinCmdline(argv), true, argv.join(" "));
  }
  for (const argv of [
    ["sleep", "60"],
    ["node", "-e", "setTimeout(() => {}, 60000)"],
    ["node.exe -e setTimeout(() => {}, 60000)"],
    ["node", "/home/x/other.mjs"],
  ]) {
    assert.equal(looksLikeTapinCmdline(argv), false, argv.join(" "));
  }
});

/** @returns {Promise<string>} */
async function tmpHome() {
  return mkdtemp(path.join(os.tmpdir(), "tapin-probe-"));
}

/**
 * A loopback server that records every request it sees.
 * @param {import("node:test").TestContext} t
 * @returns {Promise<{ port: number, requests: string[] }>}
 */
async function startStranger(t) {
  /** @type {string[]} */
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return { port: address.port, requests };
}

/**
 * A live process that is not a tapin supervisor.
 * @param {import("node:test").TestContext} t
 * @returns {Promise<number>}
 */
async function startUnrelatedProcess(t) {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    stdio: "ignore",
  });
  t.after(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  });
  assert.ok(child.pid !== undefined);
  return child.pid;
}

/**
 * @param {string} home
 * @param {number} pid
 * @param {number} port
 * @param {string} [tokenFile]
 * @returns {Promise<void>}
 */
async function writeRecord(home, pid, port, tokenFile = path.join(home, "run", "agent.token")) {
  await mkdir(path.join(home, "run"), { recursive: true, mode: 0o700 });
  await writeStackFile(home, {
    pid,
    agentPort: port,
    agentTokenFile: tokenFile,
    startedAt: new Date().toISOString(),
  });
}

/**
 * @param {string} file
 * @returns {Promise<boolean>}
 */
async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

test("a live but unrelated pid with a stranger port is stale, never probed and cleaned up", async (t) => {
  const home = await tmpHome();
  const stranger = await startStranger(t);
  const pid = await startUnrelatedProcess(t);
  await writeRecord(home, pid, stranger.port);
  await writeFile(path.join(home, "run", "agent.token"), `${TOKEN}\n`, { mode: 0o600 });
  await writeFile(path.join(home, "run", "pair_link.txt"), "https://example.test/?k=x\n");
  /** @type {string[]} */
  const logs = [];
  const logger = createLogger({ level: "debug", sink: (line) => logs.push(line) });

  const record = await readStackFile(home, logger);

  assert.equal(record, null, "a stranger pid must not count as a live tapin stack");
  assert.deepEqual(stranger.requests, [], "the stranger must see zero requests");
  assert.equal(await exists(stackFilePath(home)), false, "the stale stack.json is removed");
  assert.equal(await exists(path.join(home, "run", "agent.token")), false);
  assert.equal(await exists(path.join(home, "run", "pair_link.txt")), false);
  assert.ok(
    logs.some((line) => line.includes("stale")),
    "the stale record is reported once on the log sink",
  );
  assert.ok(!logs.join("").includes(TOKEN), "the token never reaches the log");
});

test("a real stack record (status shape + tapin process) is still found", async (t) => {
  const home = await tmpHome();
  /** @type {string[]} */
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url ?? "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ state: "locked", agent: "locked", doneCount: 0 }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  await writeRecord(home, process.pid, address.port);
  await writeFile(path.join(home, "run", "agent.token"), `${TOKEN}\n`, { mode: 0o600 });

  const record = await readStackFile(home, undefined, {
    fetch: globalThis.fetch,
  });

  assert.ok(record !== null, "a live real stack must be returned");
  assert.equal(record.pid, process.pid);
  assert.equal(record.agentPort, address.port);
  assert.deepEqual(seen, [`/${TOKEN}/status`], "the probe uses the documented status route");
  assert.ok(await exists(stackFilePath(home)), "a live record is not deleted");
});

test("a tapin process with a wrong status shape or a missing token file is stale", async (t) => {
  const home = await tmpHome();
  const stranger = await startStranger(t);
  await writeRecord(home, process.pid, stranger.port);
  await writeFile(path.join(home, "run", "agent.token"), `${TOKEN}\n`, { mode: 0o600 });

  assert.equal(
    await readStackFile(home, undefined, {
      isTapinProcess: () => true,
      fetch: globalThis.fetch,
    }),
    null,
    "a 200 answer without state/agent fields is not a tapin status",
  );
  assert.ok(stranger.requests.length > 0, "the probe was attempted for a tapin-looking pid");
  assert.equal(await exists(stackFilePath(home)), false);
});

test("stale cleanup only removes files inside <home>/run", async (t) => {
  const home = await tmpHome();
  const stranger = await startStranger(t);
  const pid = await startUnrelatedProcess(t);
  const outside = path.join(home, "outside.token");
  await writeFile(outside, `${TOKEN}\n`, { mode: 0o600 });
  await writeRecord(home, pid, stranger.port, outside);
  await writeFile(path.join(home, "run", "agent.token"), `${TOKEN}\n`, { mode: 0o600 });

  assert.equal(await readStackFile(home), null);

  assert.equal(await exists(outside), true, "a token file outside run/ is not deleted");
  assert.equal(await readFile(outside, "utf8"), `${TOKEN}\n`);
  assert.equal(await exists(stackFilePath(home)), false);
  assert.equal(await exists(path.join(home, "run", "agent.token")), false);
});

test("a dead pid keeps the old behaviour: no probe, no deletion", async (t) => {
  const home = await tmpHome();
  const stranger = await startStranger(t);
  await writeRecord(home, 999999999, stranger.port);
  await writeFile(path.join(home, "run", "agent.token"), `${TOKEN}\n`, { mode: 0o600 });

  assert.equal(await readStackFile(home), null);
  assert.deepEqual(stranger.requests, []);
  assert.equal(await exists(stackFilePath(home)), true, "dead-pid records are left for start");
});
