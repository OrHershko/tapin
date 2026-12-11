import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { TapinError } from "../../src/errors.mjs";
import { createLogger } from "../../src/logger.mjs";
import { assertPrivateMode } from "../helpers/platform.mjs";
import {
  defaultHome,
  isPidAlive,
  readStackFile,
  removeStackFile,
  resolveHome,
  stackFilePath,
  writeStackFile,
} from "../../src/run/stack-file.mjs";

/**
 * @returns {Promise<string>} Fresh temp dir under os.tmpdir().
 */
async function tmpHome() {
  return mkdtemp(path.join(os.tmpdir(), "tapin-stackfile-"));
}

/**
 * @returns {Promise<number>} A pid that has just exited (so process.kill(pid, 0) is ESRCH).
 */
function deadPid() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", () => resolve(child.pid ?? 0));
  });
}

const RECORD = {
  pid: process.pid,
  agentPort: 9340,
  agentTokenFile: "/tmp/never-the-token-itself/token",
  startedAt: new Date(0).toISOString(),
};

/** Inject a verified tapin identity + status probe for unit tests that only exercise file I/O. */
const LIVE_DEPS = {
  isTapinProcess: () => true,
  fetch: async () =>
    new Response(JSON.stringify({ state: "locked", agent: "locked", doneCount: 0 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
};

test("writeStackFile + readStackFile round trip with 0600 file in a 0700 run dir", async () => {
  const home = await tmpHome();
  const tokenFile = path.join(home, "run", "agent.token");
  const record = { ...RECORD, agentTokenFile: tokenFile };
  await writeStackFile(home, record);
  await writeFile(tokenFile, `${"ab".repeat(24)}\n`, { mode: 0o600 });
  const fileStat = await stat(stackFilePath(home));
  assertPrivateMode(fileStat, 0o600, "stack.json");
  const dirStat = await stat(path.join(home, "run"));
  assertPrivateMode(dirStat, 0o700, "run dir");
  assert.deepEqual(await readStackFile(home, undefined, LIVE_DEPS), record);
  const raw = await readFile(stackFilePath(home), "utf8");
  assert.equal(raw.includes('"token":'), false, "no token value may be stored");
  // JSON escapes Windows backslashes, so compare the parsed value, not the raw bytes.
  assert.equal(JSON.parse(raw).agentTokenFile, record.agentTokenFile);
});

test("writeStackFile is atomic: no temp file is left behind", async () => {
  const home = await tmpHome();
  await writeStackFile(home, RECORD);
  assert.deepEqual((await readdir(path.join(home, "run"))).sort(), ["stack.json"]);
});

test("writeStackFile rejects records that carry a token or unknown keys", async () => {
  const home = await tmpHome();
  await assert.rejects(
    writeStackFile(home, { ...RECORD, agentToken: "abc123" }),
    (err) => err instanceof TapinError && err.code === "STACK_RECORD_FORBIDDEN_FIELD",
  );
  await assert.rejects(
    writeStackFile(home, { ...RECORD, token: "abc123" }),
    (err) => err instanceof TapinError && err.code === "STACK_RECORD_FORBIDDEN_FIELD",
  );
  await assert.rejects(
    writeStackFile(home, { ...RECORD, extra: 1 }),
    (err) => err instanceof TapinError && err.code === "STACK_RECORD_INVALID",
  );
  await assert.rejects(
    writeStackFile(home, { ...RECORD, agentPort: 0 }),
    (err) => err instanceof TapinError && err.code === "STACK_RECORD_INVALID",
  );
  await assert.rejects(
    writeStackFile(home, "nope"),
    (err) => err instanceof TapinError && err.code === "STACK_RECORD_INVALID",
  );
});

test("readStackFile returns null for missing, malformed, invalid-shape and stale files", async () => {
  const home = await tmpHome();
  assert.equal(await readStackFile(home), null);

  await mkdir(path.join(home, "run"), { recursive: true });
  await writeFile(stackFilePath(home), "not json");
  assert.equal(await readStackFile(home), null);

  await writeFile(stackFilePath(home), JSON.stringify({ pid: 1 }));
  assert.equal(await readStackFile(home), null);

  const pid = await deadPid();
  await writeStackFile(home, { ...RECORD, pid });
  assert.equal(await readStackFile(home), null, "stale pid must read as no stack");
});

test("removeStackFile removes the file and tolerates a missing one", async () => {
  const home = await tmpHome();
  await removeStackFile(home);
  await writeStackFile(home, RECORD);
  await removeStackFile(home);
  assert.equal(await readStackFile(home), null);
});

test("isPidAlive: own pid alive, dead pid not", async () => {
  assert.equal(isPidAlive(process.pid), true);
  assert.equal(isPidAlive(await deadPid()), false);
});

test("resolveHome: --home wins, then TAPIN_HOME, then XDG/default; missing config.mjs falls back", async () => {
  const logger = createLogger({ level: "debug", sink: () => {} });
  const home = await tmpHome();
  assert.equal(
    await resolveHome({ home: path.join(home, "explicit"), env: {}, logger }),
    path.join(home, "explicit"),
  );
  assert.equal(
    await resolveHome({ env: { TAPIN_HOME: path.join(home, "envhome") }, logger }),
    path.join(home, "envhome"),
  );
  // XDG is a POSIX convention; Windows uses %LOCALAPPDATA%/tapin.
  const stateEnv =
    process.platform === "win32"
      ? { LOCALAPPDATA: path.join(home, "xdg") }
      : { XDG_STATE_HOME: path.join(home, "xdg") };
  assert.equal(await resolveHome({ env: stateEnv, logger }), path.join(home, "xdg", "tapin"));
  // src/config.mjs does not exist in this worktree: the lazy import must fall back, not throw.
  assert.equal(await resolveHome({ env: {}, logger }), defaultHome({}));
});

test("defaultHome platform branches", () => {
  assert.equal(
    defaultHome({ LOCALAPPDATA: "C:\\Local" }, "win32", "C:\\Users\\x"),
    path.join("C:\\Local", "tapin"),
  );
  assert.equal(
    defaultHome({}, "linux", "/home/x"),
    path.join("/home/x", ".local", "state", "tapin"),
  );
});
