import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { UsageError } from "../../src/errors.mjs";
import { readStackFile, writeStackFile } from "../../src/run/stack-file.mjs";
import { processStartTime } from "../../src/run/stack-probe.mjs";
import { defaultExec } from "../../src/run/tailscale.mjs";
import { assertPrivateMode } from "../helpers/platform.mjs";
import {
  FAKE_TS as FAKE_TS_PATH,
  SECRETS,
  anyContains,
  dirEmpty,
  makeHarness,
} from "./supervisor-harness.mjs";

/** @param {string} text @returns {string} */
function lastLine(text) {
  const line = text.trim().split("\n").pop();
  assert.ok(line !== undefined && line !== "");
  return line;
}

/**
 * Read a file once it appears with the expected content. `echo ... >> file` creates the
 * file before the write is visible, so an existence check alone can read "".
 *
 * @param {string} file
 * @param {RegExp} pattern
 * @param {number} [timeoutMs]
 * @returns {Promise<string>}
 */
async function readEventually(file, pattern, timeoutMs = 5000) {
  const { readFile } = await import("node:fs/promises");
  const deadline = Date.now() + timeoutMs;
  /** @type {unknown} */
  let last;
  while (Date.now() < deadline) {
    try {
      const text = await readFile(file, "utf8");
      if (pattern.test(text)) return text;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw last ?? new Error(`${file} did not contain ${pattern} in ${timeoutMs} ms`);
}

/** @param {import("./supervisor-harness.mjs").Harness} h @returns {Promise<void>} */
async function waitReady(h) {
  assert.ok(
    await h.waitFor(() => h.printed.some((l) => l.startsWith("READY pair_link_file="))),
    `READY line not printed; logs=${h.logs.join(" | ")}`,
  );
}

test("happy path (mode none): READY once, files 0600, SIGTERM cleans everything, code 0", async (t) => {
  const h = await makeHarness(t, { uiArgs: ["--pair-after=60"], pairWindowMs: 60000 });
  await waitReady(h);
  assert.equal(h.printed.filter((l) => l.startsWith("READY pair_link_file=")).length, 1);
  const readyLine = h.printed.find((l) => l.startsWith("READY pair_link_file="));
  assert.ok(readyLine !== undefined);
  const pairLinkFile = readyLine.slice("READY pair_link_file=".length);
  assert.equal(pairLinkFile, path.join(h.runDir, "pair_link.txt"));
  // files written with the right modes and content
  const link = await readFile(pairLinkFile, "utf8");
  assert.match(link, /^http:\/\/127\.0\.0\.1:\d+\/\?k=[0-9a-f]{36}\n$/);
  assert.ok(link.includes(SECRETS.pairKey), "link carries the pair key");
  assertPrivateMode(await stat(pairLinkFile), 0o600, "pair_link.txt");
  assertPrivateMode(await stat(path.join(h.runDir, "agent.token")), 0o600, "agent.token");
  assertPrivateMode(await stat(path.join(h.runDir, "stack.json")), 0o600, "stack.json");
  assert.equal(
    (await readFile(path.join(h.runDir, "agent.token"), "utf8")).trim(),
    SECRETS.agentToken,
  );
  const stack = JSON.parse(await readFile(path.join(h.runDir, "stack.json"), "utf8"));
  const expectedKeys = ["agentPort", "agentTokenFile", "pid", "startedAt"];
  const ownStart = processStartTime(process.pid);
  if (ownStart !== null) expectedKeys.push("pidStart");
  assert.deepEqual(Object.keys(stack).sort(), expectedKeys.sort());
  assert.equal("instanceId" in stack, false, "F9: the dead instanceId field is gone");
  if (ownStart !== null) assert.equal(stack.pidStart, ownStart);
  assert.equal(typeof stack.agentPort, "number");
  assert.ok(
    !JSON.stringify(stack).includes(SECRETS.agentToken),
    "stack.json must not hold the token",
  );
  const live = await readStackFile(h.home, undefined, { isTapinProcess: () => true });
  assert.ok(live !== null, "the running stack answers the documented status probe");
  assert.equal(live.pid, process.pid);
  h.sup.signal("SIGTERM");
  const res = await h.result;
  assert.equal(res.code, 0);
  assert.match(res.reason, /signal SIGTERM/);
  assert.ok(
    await dirEmpty(h.runDir),
    `run dir must be empty after stop: ${await dirEmpty(h.runDir)}`,
  );
});

test("secrets never in argv/env; boot is ONE stdin line per child; no secret in logs/stdout", async (t) => {
  const h = await makeHarness(t, { uiArgs: ["--pair-after=60"] });
  await waitReady(h);
  const secrets = Object.values(SECRETS);
  for (const call of h.spawnCalls) {
    const blob = JSON.stringify({
      cmd: call.cmd,
      args: call.args,
      env: call.env,
      stdio: call.stdio,
    });
    for (const s of secrets)
      assert.ok(!blob.includes(s), `secret leaked into spawn argv/env: ${blob.slice(0, 200)}`);
  }
  assert.equal(h.spawnCalls.length, 2, "gate then ui");
  assert.ok(h.spawnCalls[0].args[0].endsWith("gate-fake.mjs"));
  assert.ok(h.spawnCalls[1].args[0].endsWith("ui-fake.mjs"));
  assert.deepEqual(h.spawnCalls[0].stdio, "pipe,pipe,pipe");
  // boot messages: exactly one line each, on stdin, containing the secrets by design
  assert.equal(h.stdinWrites.length, 2);
  const gateBoot = JSON.parse(h.stdinWrites[0]);
  const uiBoot = JSON.parse(h.stdinWrites[1]);
  assert.equal(gateBoot.role, "gate");
  assert.equal(gateBoot.secrets.agentToken, SECRETS.agentToken);
  assert.equal(gateBoot.secrets.phoneToken, SECRETS.phoneToken);
  assert.equal(uiBoot.role, "ui");
  assert.equal(uiBoot.secrets.pairKey, SECRETS.pairKey);
  assert.ok(Array.isArray(uiBoot.uiHosts) && uiBoot.uiHosts.includes("127.0.0.1:9341"));
  assert.ok(uiBoot.uiHosts.includes("localhost:9341"));
  assert.equal(uiBoot.siteLabels.example, "Example");
  assert.equal(
    uiBoot.gatePort,
    JSON.parse(await readFile(path.join(h.runDir, "stack.json"), "utf8")).agentPort,
  );
  // no secret anywhere in logs or printed lines
  for (const s of secrets) {
    assert.ok(!anyContains(h.logs, s), `secret in logs: ${s.slice(0, 8)}`);
    assert.ok(!anyContains(h.printed, s), `secret in stdout: ${s.slice(0, 8)}`);
  }
  // signals registered
  assert.deepEqual(h.signals, ["SIGINT", "SIGTERM", "SIGHUP"]);
  h.sup.signal("SIGINT");
  const res = await h.result;
  assert.equal(res.code, 0);
  assert.ok(await dirEmpty(h.runDir));
  // the fake children saw exactly ONE boot line each and exited 0 on shutdown
  const gateState = JSON.parse(
    lastLine(await readFile(path.join(h.stateDir, "gate.json"), "utf8")),
  );
  const uiState = JSON.parse(lastLine(await readFile(path.join(h.stateDir, "ui.json"), "utf8")));
  assert.equal(gateState.bootLines, 1);
  assert.equal(uiState.bootLines, 1);
  assert.equal(gateState.code, 0);
  assert.equal(uiState.code, 0);
});

test("happy path tailscale-serve: dns in link + uiHosts, serve on/off recorded, cleanup", async (t) => {
  const tsState = await (
    await import("node:fs/promises")
  ).mkdtemp(path.join((await import("node:os")).tmpdir(), "tapin-fakets-"));
  const prevTs = process.env.FAKE_TS_STATE;
  process.env.FAKE_TS_STATE = tsState;
  t.after(() => {
    if (prevTs === undefined) delete process.env.FAKE_TS_STATE;
    else process.env.FAKE_TS_STATE = prevTs;
  });
  const h = await makeHarness(t, {
    config: { remote: { mode: "tailscale-serve", servePort: 8445 } },
    uiArgs: ["--pair-after=60"],
    execResult: (bin, args) =>
      args[0] === "status"
        ? {
            stdout: JSON.stringify({
              BackendState: "Running",
              CertDomains: ["tail1234.ts.net"],
              Self: { Online: true, DNSName: "fakehost.tail1234.ts.net." },
            }),
            status: 0,
          }
        : defaultExec(bin, args), // run the fake script for serve off (handles .cmd on win32)
    fetch: async () => ({ status: 403 }),
  });
  await waitReady(h);
  const link = await readFile(path.join(h.runDir, "pair_link.txt"), "utf8");
  assert.match(link, /^https:\/\/fakehost\.tail1234\.ts\.net:8445\/\?k=[0-9a-f]{36}\n$/);
  const uiBoot = JSON.parse(h.stdinWrites[1]);
  assert.ok(uiBoot.uiHosts.includes("fakehost.tail1234.ts.net:8445"));
  // tailscale status was read through the fake bin, and the serve mapping was spawned
  assert.ok(
    h.execCalls.some((c) => c.args[0] === "status" && /tailscale-fake(\.cmd)?$/.test(c.bin)),
  );
  const serveSpawn = h.spawnCalls.find((c) => String(c.args[0]) === "serve");
  assert.ok(serveSpawn, "tailscale serve child must be spawned");
  assert.equal(serveSpawn.cmd, FAKE_TS_PATH);
  assert.match(String(serveSpawn.args[2]), /^http:\/\/127\.0\.0\.1:\d+$/);
  // The Windows batch fixture starts cmd.exe asynchronously, so wait for it to record the
  // mapping before stopping the stack (a stop kills the foreground serve child).
  const serveLog = await readEventually(
    path.join(tsState, "serve.log"),
    /serve --https=8445 http:\/\/127\.0\.0\.1:\d+/,
  );
  h.sup.signal("SIGTERM");
  const res = await h.result;
  assert.equal(res.code, 0);
  assert.ok(await dirEmpty(h.runDir));
  const fs = await import("node:fs/promises");
  const offLog = await fs.readFile(path.join(tsState, "off.log"), "utf8");
  assert.match(serveLog, /serve --https=8445 http:\/\/127\.0\.0\.1:\d+/);
  assert.match(offLog, /off --https=8445/);
  assert.ok(h.execCalls.some((c) => c.args.join(" ") === "serve --https=8445 off"));
  for (const s of Object.values(SECRETS)) {
    assert.ok(!anyContains(h.logs, s));
    assert.ok(!anyContains(h.printed, s));
  }
});

test("stale stack files are replaced, not fatal", async (t) => {
  // stale artifacts of a hard-killed run exist BEFORE the supervisor starts
  const { mkdtemp, mkdir, writeFile: wf } = await import("node:fs/promises");
  const os = await import("node:os");
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-sup-"));
  const runDir = path.join(home, "run");
  await mkdir(runDir, { recursive: true });
  await writeStackFile(home, {
    pid: 999999999,
    agentPort: 1,
    agentTokenFile: path.join(runDir, "agent.token"),
    startedAt: "2000-01-01T00:00:00.000Z",
  });
  await wf(path.join(runDir, "agent.token"), "stale\n");
  await wf(path.join(runDir, "pair_link.txt"), "stale\n");
  const h = await makeHarness(t, { home, uiArgs: ["--pair-after=60"] });
  await waitReady(h);
  const stack = JSON.parse(await readFile(path.join(h.runDir, "stack.json"), "utf8"));
  assert.equal(stack.pid, process.pid);
  assert.equal(
    (await readFile(path.join(h.runDir, "agent.token"), "utf8")).trim(),
    SECRETS.agentToken,
  );
  h.sup.signal("SIGTERM");
  const res = await h.result;
  assert.equal(res.code, 0);
  assert.ok(await dirEmpty(h.runDir));
});

test("a live-but-unrelated pid + stranger port is stale: start proceeds and never probes", async (t) => {
  const http = await import("node:http");
  const { spawn } = await import("node:child_process");
  const { mkdtemp, mkdir, writeFile: wf } = await import("node:fs/promises");
  const os = await import("node:os");
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-sup-"));
  const runDir = path.join(home, "run");
  await mkdir(runDir, { recursive: true });
  /** @type {string[]} */
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url ?? "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":1}');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const unrelated = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    stdio: "ignore",
  });
  t.after(() => {
    try {
      unrelated.kill("SIGKILL");
    } catch {
      // already gone
    }
  });
  assert.ok(unrelated.pid !== undefined);
  await writeStackFile(home, {
    pid: unrelated.pid,
    agentPort: address.port,
    agentTokenFile: path.join(runDir, "agent.token"),
    startedAt: "2000-01-01T00:00:00.000Z",
  });
  await wf(path.join(runDir, "agent.token"), "stale\n");
  await wf(path.join(runDir, "pair_link.txt"), "stale\n");
  const h = await makeHarness(t, { home, uiArgs: ["--pair-after=60"] });
  await waitReady(h);
  assert.deepEqual(requests, [], "the stranger port must see zero requests");
  h.sup.signal("SIGTERM");
  const res = await h.result;
  assert.equal(res.code, 0);
  assert.ok(await dirEmpty(h.runDir));
});

test("live stack refusal: UsageError, nothing spawned, files untouched", async (t) => {
  const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
  const os = await import("node:os");
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-sup-"));
  const runDir = path.join(home, "run");
  await mkdir(runDir, { recursive: true });
  await writeFile(path.join(runDir, "agent.token"), "ab".repeat(24) + "\n", { mode: 0o600 });
  await writeStackFile(home, {
    pid: process.pid,
    agentPort: 9340,
    agentTokenFile: path.join(runDir, "agent.token"),
    startedAt: new Date().toISOString(),
  });
  const h = await makeHarness(t, {
    home,
    probeDeps: {
      isTapinProcess: () => true,
      fetch: async () =>
        new Response(JSON.stringify({ state: "locked", agent: "locked", doneCount: 0 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    },
  });
  await assert.rejects(
    h.result,
    (err) =>
      err instanceof UsageError &&
      /live tapin stack already exists/.test(err.message) &&
      /stack\.json/.test(err.message),
  );
  assert.equal(h.spawnCalls.length, 0, "no child may be spawned when a live stack exists");
  assert.ok(!(await dirEmpty(h.runDir)), "the live stack's files must be left alone");
});

test("F1: a live stack that fails the status probe is refused with a retry message, not deleted", async (t) => {
  const { mkdtemp, mkdir, readFile } = await import("node:fs/promises");
  const os = await import("node:os");
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-sup-"));
  const runDir = path.join(home, "run");
  await mkdir(runDir, { recursive: true });
  await writeStackFile(home, {
    pid: process.pid,
    agentPort: 9340,
    agentTokenFile: path.join(runDir, "agent.token"),
    startedAt: new Date().toISOString(),
  });
  const token = "cd".repeat(24);
  await (await import("node:fs/promises")).writeFile(path.join(runDir, "agent.token"), token);
  const h = await makeHarness(t, {
    home,
    probeDeps: {
      isTapinProcess: () => true,
      fetch: async () => {
        throw new Error("The operation was aborted due to timeout");
      },
    },
  });

  await assert.rejects(
    h.result,
    (err) =>
      err instanceof UsageError &&
      /running but did not answer the status probe/.test(err.message) &&
      /try again/.test(err.message),
  );
  assert.equal(h.spawnCalls.length, 0, "nothing may be spawned for a live unverified stack");
  assert.equal(
    JSON.parse(await readFile(path.join(runDir, "stack.json"), "utf8")).pid,
    process.pid,
    "the live stack's record is left untouched",
  );
  assert.equal((await readFile(path.join(runDir, "agent.token"), "utf8")).trim(), token);
});
