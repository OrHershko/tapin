import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ConfigError } from "../../src/errors.mjs";
import { defaultExec, probeServe, startServe, tailscaleDnsName } from "../../src/run/tailscale.mjs";

const FAKE_BIN = fileURLToPath(new URL("../fixtures/tailscale-fake", import.meta.url));
const FAKE_CMD = fileURLToPath(new URL("../fixtures/tailscale-fake.cmd", import.meta.url));
// defaultExec/defaultSpawn route a .cmd through cmd.exe on win32; the POSIX fixture is bash.
const FAKE = process.platform === "win32" ? FAKE_CMD : FAKE_BIN;

/** @param {Record<string, unknown>} overrides @returns {(bin: string, args: string[]) => { stdout: string, status: number }} */
const execOf = (overrides) => (_bin, _args) => ({ stdout: JSON.stringify(overrides), status: 0 });

const HEALTHY = {
  BackendState: "Running",
  CertDomains: ["tail1234.ts.net"],
  Self: { Online: true, DNSName: "fakehost.tail1234.ts.net.", HostName: "fakehost" },
};

test("tailscaleDnsName: parses Self.DNSName and strips the trailing dot", async () => {
  const name = await tailscaleDnsName({ exec: execOf(HEALTHY) });
  assert.equal(name, "fakehost.tail1234.ts.net");
  const noDot = await tailscaleDnsName({
    exec: execOf({ ...HEALTHY, Self: { ...HEALTHY.Self, DNSName: "h.tail1234.ts.net" } }),
  });
  assert.equal(noDot, "h.tail1234.ts.net");
  // 443-style: DNSName equal to a CertDomain itself
  const eq = await tailscaleDnsName({
    exec: execOf({
      ...HEALTHY,
      CertDomains: ["tail1234.ts.net"],
      Self: { ...HEALTHY.Self, DNSName: "tail1234.ts.net." },
    }),
  });
  assert.equal(eq, "tail1234.ts.net");
});

test("tailscaleDnsName accepts a plain string stdout from exec", async () => {
  const name = await tailscaleDnsName({
    exec: () => JSON.stringify(HEALTHY),
  });
  assert.equal(name, "fakehost.tail1234.ts.net");
});

test("tailscaleDnsName: clear ConfigError when not running / MagicDNS off / HTTPS certs off", async () => {
  await assert.rejects(
    () => tailscaleDnsName({ exec: execOf({ ...HEALTHY, BackendState: "NeedsLogin" }) }),
    (err) =>
      err instanceof ConfigError && /not running \(BackendState=NeedsLogin\)/.test(err.message),
  );
  await assert.rejects(
    () =>
      tailscaleDnsName({ exec: execOf({ ...HEALTHY, Self: { Online: false, DNSName: "x." } }) }),
    (err) => err instanceof ConfigError && /not online/.test(err.message),
  );
  await assert.rejects(
    () => tailscaleDnsName({ exec: execOf({ ...HEALTHY, Self: { Online: true } }) }),
    (err) => err instanceof ConfigError && /MagicDNS is off/.test(err.message),
  );
  await assert.rejects(
    () => tailscaleDnsName({ exec: execOf({ ...HEALTHY, CertDomains: [] }) }),
    (err) => err instanceof ConfigError && /HTTPS certificates are off/.test(err.message),
  );
  await assert.rejects(
    () =>
      tailscaleDnsName({
        exec: execOf({ ...HEALTHY, Self: { ...HEALTHY.Self, DNSName: "other.tail999.ts.net." } }),
      }),
    (err) => err instanceof ConfigError && /no CertDomains entry covers/.test(err.message),
  );
  await assert.rejects(
    () => tailscaleDnsName({ exec: () => ({ stdout: "not json", status: 0 }) }),
    (err) => err instanceof ConfigError && /did not return JSON/.test(err.message),
  );
  await assert.rejects(
    () => tailscaleDnsName({ exec: () => ({ stdout: "", status: 1 }) }),
    (err) => err instanceof ConfigError && /exited with code 1/.test(err.message),
  );
  await assert.rejects(
    () =>
      tailscaleDnsName({
        exec: () => {
          throw new Error("ENOENT");
        },
      }),
    (err) => err instanceof ConfigError && /failed to run/.test(err.message),
  );
  await assert.rejects(
    () => tailscaleDnsName({ exec: execOf({ Self: null }) }),
    (err) => err instanceof ConfigError && /no Self/.test(err.message),
  );
});

test("tailscaleDnsName works against the FAKE executable (bin injectable, default exec)", async () => {
  assert.ok(existsSync(FAKE), "fake tailscale fixture must exist");
  const name = await tailscaleDnsName({ bin: FAKE });
  assert.equal(name, "fakehost.tail1234.ts.net");
});

/**
 * @returns {{ calls: string[][], child: EventEmitter & { kill: () => void }, spawnFn: (bin: string, args: string[]) => import("node:child_process").ChildProcess }}
 */
function fakeSpawnCapture() {
  /** @type {string[][]} */
  const calls = [];
  const child = Object.assign(new EventEmitter(), { kill: () => {} });
  const spawnFn = (/** @type {string} */ _bin, /** @type {string[]} */ args) => {
    calls.push(args);
    return /** @type {import("node:child_process").ChildProcess} */ (
      /** @type {unknown} */ (child)
    );
  };
  return { calls, child, spawnFn };
}

test("startServe spawns the foreground mapping and stop() runs serve off exactly once", async () => {
  const { calls, child, spawnFn } = fakeSpawnCapture();
  /** @type {string[][]} */
  const execCalls = [];
  const handle = startServe({
    bin: "/fake/tailscale",
    spawn: spawnFn,
    exec: (/** @type {string} */ _bin, /** @type {string[]} */ args) => {
      execCalls.push(args);
      return { stdout: "", status: 0 };
    },
    servePort: 8445,
    uiPort: 9341,
  });
  assert.equal(handle.servePort, 8445);
  assert.deepEqual(calls, [["serve", "--https=8445", "http://127.0.0.1:9341"]]);
  assert.ok(child);
  await handle.stop();
  await handle.stop();
  assert.deepEqual(execCalls, [["serve", "--https=8445", "off"]]);
});

test("startServe validates ports", () => {
  assert.throws(
    () => startServe({ servePort: 0, uiPort: 1, spawn: () => /** @type {never} */ ({}) }),
    ConfigError,
  );
  assert.throws(
    () => startServe({ servePort: 1, uiPort: 70000, spawn: () => /** @type {never} */ ({}) }),
    ConfigError,
  );
});

test("startServe + stop against the FAKE executable records serve and off", async () => {
  assert.ok(existsSync(FAKE));
  const state = await mkdtemp(path.join(os.tmpdir(), "tapin-fakets-"));
  const prev = process.env.FAKE_TS_STATE;
  process.env.FAKE_TS_STATE = state;
  try {
    const handle = startServe({ bin: FAKE, servePort: 8445, uiPort: 9341 });
    // Wait for the fixture to record the mapping; a fixed sleep races cmd.exe startup on a
    // loaded Windows runner and stop() kills the foreground child.
    let serveLog = "";
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try {
        serveLog = await readFile(path.join(state, "serve.log"), "utf8");
        if (serveLog.trim() !== "") break;
      } catch {
        // not created yet
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    await handle.stop();
    const offLog = await readFile(path.join(state, "off.log"), "utf8");
    assert.match(serveLog, /serve --https=8445 http:\/\/127\.0\.0\.1:9341/);
    assert.match(offLog, /off --https=8445/);
  } finally {
    if (prev === undefined) delete process.env.FAKE_TS_STATE;
    else process.env.FAKE_TS_STATE = prev;
  }
});

test("defaultExec runs a real subprocess (the FAKE bin) and returns stdout", () => {
  const res = defaultExec(FAKE, ["status", "--json"]);
  assert.ok(typeof res !== "string");
  assert.equal(res.status, 0);
  assert.match(String(res.stdout), /fakehost\.tail1234\.ts\.net\./);
  const missing = defaultExec(path.join(os.tmpdir(), "no-such-bin-xyz"), ["status"]);
  assert.ok(typeof missing !== "string");
  assert.notEqual(missing.status, 0);
});

test("probeServe: any HTTP status answers, network failure does not", async () => {
  const ok = await probeServe("https://h:8445/", async () => ({ status: 403 }));
  assert.deepEqual(ok, { ok: true, status: 403 });
  const bad = await probeServe("https://h:8445/", async () => {
    throw new Error("ECONNREFUSED");
  });
  assert.equal(bad.ok, false);
  assert.match(bad.error ?? "", /ECONNREFUSED/);
});
