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
import {
  looksLikeTapinCmdline,
  processStartTime,
  isTapinProcess,
} from "../../src/run/stack-probe.mjs";
import { readStackFile, stackFilePath, writeStackFile } from "../../src/run/stack-file.mjs";

const TOKEN = "ab".repeat(24);

test("the tapin identity matcher accepts only the supervisor entry point at argv[1]", () => {
  for (const argv of [
    ["node", "src/cli/index.mjs", "start"],
    ["node", "/opt/tapin/src/cli/index.mjs", "start", "--site", "example"],
    ["node", "C:\\tapin\\src\\cli\\index.mjs", "start"],
    ["node", "/opt/tapin/src/run/supervisor.mjs"],
    ["/usr/local/bin/tapin", "start"],
    ["/usr/local/bin/tapin.exe", "start"],
    ["node", "/usr/local/bin/tapin", "start"],
    // macOS `ps` / Windows CIM return the whole command line as one string. Windows quotes
    // a script path that contains spaces (an unquoted Program Files path is unparseable).
    ["node.exe  C:\\tapin\\src\\cli\\index.mjs start"],
    ['"C:\\Program Files\\nodejs\\node.exe" "C:\\Program Files\\tapin\\src\\cli\\index.mjs" start'],
    ['"C:\\Program Files\\nodejs\\node.exe" "C:\\Program Files\\tapin\\src\\run\\supervisor.mjs"'],
    ["node.exe C:\\tapin\\src\\run\\supervisor.mjs"],
  ]) {
    assert.equal(looksLikeTapinCmdline(argv), true, argv.join(" "));
  }
  for (const argv of [
    // F6: these are NOT the supervisor, even though they contain a tapin-looking word.
    ["vim", "tapin-todo.md"],
    ["python3", "tapin-helper.py"],
    ["node", "/usr/local/bin/tapin", "mcp"],
    ["/usr/local/bin/tapin", "status"],
    // The CLI script needs the `start` command; any other command is a different tapin process.
    ["node", "src/cli/index.mjs"],
    ["node", "src/cli/index.mjs", "status"],
    // Only position 1 (after the node binary) is the script; a later argument is data.
    ["node", "wrapper.mjs", "/opt/tapin/src/cli/index.mjs", "start"],
    ["sleep", "60"],
    ["node", "-e", "setTimeout(() => {}, 60000)"],
    ["node.exe -e setTimeout(() => {}, 60000)"],
    ["node", "/home/x/other.mjs"],
  ]) {
    assert.equal(looksLikeTapinCmdline(argv), false, argv.join(" "));
  }
});

test("processStartTime reads a stable fingerprint for this process", () => {
  const first = processStartTime(process.pid);
  assert.equal(typeof first, "string");
  assert.ok(first !== null && first.length > 0);
  assert.equal(processStartTime(process.pid), first, "the fingerprint must be stable");
  assert.equal(processStartTime(999999999), null, "a dead pid has no fingerprint");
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
 * @param {string} [pidStart]
 * @returns {Promise<void>}
 */
async function writeRecord(
  home,
  pid,
  port,
  tokenFile = path.join(home, "run", "agent.token"),
  pidStart,
) {
  await mkdir(path.join(home, "run"), { recursive: true, mode: 0o700 });
  await writeStackFile(home, {
    pid,
    agentPort: port,
    agentTokenFile: tokenFile,
    startedAt: new Date().toISOString(),
    ...(pidStart === undefined ? {} : { pidStart }),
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

test("identity UNKNOWN keeps a live stack's files and never sends the token", async (t) => {
  const home = await tmpHome();
  const stranger = await startStranger(t);
  const pid = await startUnrelatedProcess(t);
  await writeRecord(home, pid, stranger.port);
  await writeFile(path.join(home, "run", "agent.token"), `${TOKEN}\n`, { mode: 0o600 });
  await writeFile(path.join(home, "run", "pair_link.txt"), "https://example.test/?k=x\n");

  const record = await readStackFile(home, undefined, {
    identityState: () => ({ state: "unknown", reason: "the identity probe timed out" }),
    fetch: () => {
      throw new Error("an unverified stack must not be probed");
    },
  });

  assert.ok(record !== null, "a live but unverifiable process must keep the record");
  assert.equal(record.pid, pid);
  assert.equal(record.verified, false);
  assert.deepEqual(stranger.requests, [], "the token must not be sent to an unverified process");
  assert.equal(await exists(stackFilePath(home)), true, "the unverified record is kept");
  assert.equal(await exists(path.join(home, "run", "agent.token")), true);
  assert.equal(await exists(path.join(home, "run", "pair_link.txt")), true);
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

test("F1: a status probe that times out keeps a live stack's files and reports verified:false", async () => {
  const home = await tmpHome();
  await writeRecord(home, process.pid, 9340);
  await writeFile(path.join(home, "run", "agent.token"), `${TOKEN}\n`, { mode: 0o600 });
  await writeFile(path.join(home, "run", "pair_link.txt"), "https://example.test/?k=x\n");
  /** @type {string[]} */
  const logs = [];
  const logger = createLogger({ level: "debug", sink: (line) => logs.push(line) });

  // Deterministic timeout: the injected fetch rejects the way AbortSignal.timeout does; no
  // wall-clock sleep is involved.
  const record = await readStackFile(home, logger, {
    isTapinProcess: () => true,
    fetch: async () => {
      throw new Error("The operation was aborted due to timeout");
    },
  });

  assert.ok(record !== null, "a live identity-verified stack must be returned");
  assert.equal(record.pid, process.pid);
  assert.equal(record.verified, false, "the status probe did not verify the gate");
  assert.equal(
    await exists(stackFilePath(home)),
    true,
    "a probe timeout must never delete the live stack record",
  );
  assert.equal(await exists(path.join(home, "run", "agent.token")), true);
  assert.equal(await exists(path.join(home, "run", "pair_link.txt")), true);
  assert.ok(
    logs.some((line) => line.includes("did not answer the status probe")),
    "the unverified stack is reported on the log sink",
  );
  assert.ok(!logs.join("").includes(TOKEN), "the token never reaches the log");
});

test("F1: a non-200 status answer keeps a live stack's files and reports verified:false", async (t) => {
  const home = await tmpHome();
  const stranger = await startStranger(t);
  await writeRecord(home, process.pid, stranger.port);
  await writeFile(path.join(home, "run", "agent.token"), `${TOKEN}\n`, { mode: 0o600 });

  const record = await readStackFile(home, undefined, {
    isTapinProcess: () => true,
    fetch: async () => new Response("not a tapin status", { status: 500 }),
  });

  assert.ok(record !== null);
  assert.equal(record.verified, false);
  assert.equal(await exists(stackFilePath(home)), true);
  assert.equal(await exists(path.join(home, "run", "agent.token")), true);
});

test("F6: a record whose pidStart does not match the live pid is stale, even if argv looks right", async () => {
  const home = await tmpHome();
  await writeRecord(home, process.pid, 9340, undefined, "not-this-process-start-time");
  await writeFile(path.join(home, "run", "agent.token"), `${TOKEN}\n`, { mode: 0o600 });

  const record = await readStackFile(home);

  assert.equal(record, null, "a reused pid with a different start time must be stale");
  assert.equal(await exists(stackFilePath(home)), false);
  assert.equal(await exists(path.join(home, "run", "agent.token")), false);
});

test("F6: the identity check receives the recorded pidStart", async () => {
  const home = await tmpHome();
  await writeRecord(home, process.pid, 9340, undefined, "start-123");
  await writeFile(path.join(home, "run", "agent.token"), `${TOKEN}\n`, { mode: 0o600 });
  /** @type {Array<[number, string | undefined]>} */
  const calls = [];

  const record = await readStackFile(home, undefined, {
    isTapinProcess: (pid, pidStart) => {
      calls.push([pid, pidStart]);
      return false;
    },
  });

  assert.equal(record, null);
  assert.deepEqual(calls, [[process.pid, "start-123"]]);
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

test("F1: a dead pid is deterministic evidence and removes the run files", async (t) => {
  const home = await tmpHome();
  const stranger = await startStranger(t);
  await writeRecord(home, 999999999, stranger.port);
  await writeFile(path.join(home, "run", "agent.token"), `${TOKEN}\n`, { mode: 0o600 });
  await writeFile(path.join(home, "run", "pair_link.txt"), "https://example.test/?k=x\n");
  let stale = false;

  assert.equal(
    await readStackFile(home, undefined, {
      onStale: () => {
        stale = true;
      },
    }),
    null,
  );
  assert.deepEqual(stranger.requests, [], "a dead pid is never probed");
  assert.equal(await exists(stackFilePath(home)), false, "a dead-pid record is removed");
  assert.equal(await exists(path.join(home, "run", "agent.token")), false);
  assert.equal(await exists(path.join(home, "run", "pair_link.txt")), false);
  assert.equal(stale, true, "callers are told that a stale record was removed");
});

test("isTapinProcess: false positives are rejected and a real supervisor path is accepted", async (t) => {
  assert.equal(
    isTapinProcess(process.pid),
    true,
    "the in-process harness is tapin by construction",
  );

  const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", "tapin-todo.md"], {
    stdio: "ignore",
  });
  t.after(() => {
    try {
      sleeper.kill("SIGKILL");
    } catch {
      // already gone
    }
  });
  assert.ok(sleeper.pid !== undefined);
  assert.equal(
    isTapinProcess(sleeper.pid),
    false,
    "an argument named tapin-todo.md is not identity",
  );

  const helper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", "tapin-helper.py"], {
    stdio: "ignore",
  });
  t.after(() => {
    try {
      helper.kill("SIGKILL");
    } catch {
      // already gone
    }
  });
  assert.ok(helper.pid !== undefined);
  assert.equal(
    isTapinProcess(helper.pid),
    false,
    "an argument named tapin-helper.py is not identity",
  );
});
