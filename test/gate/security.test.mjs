import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { PROFILE_SITE_TAG, decryptVaultWithKey } from "../../src/vault/index.mjs";
import {
  PASSPHRASE,
  TOKENS,
  call,
  createScriptedPage,
  done,
  startTestGate,
  unlockFixture,
} from "./support.mjs";

const COOKIE_VALUE = "cookie-value-that-must-never-be-logged";
const STORAGE_SECRET = "page-storage-secret-that-must-never-be-logged";
const FETCH_SECRET = "fetch-response-body-that-must-never-be-logged";
const INSERT_SECRET = "insert-secret-text-that-must-never-be-logged";
const AUTHORIZATION = "Bearer authorization-value-that-must-never-be-logged";

const SECRETS = [
  TOKENS.agentToken,
  TOKENS.phoneToken,
  PASSPHRASE,
  COOKIE_VALUE,
  STORAGE_SECRET,
  FETCH_SECRET,
  INSERT_SECRET,
  AUTHORIZATION,
];

/**
 * @param {string} dir
 * @returns {string[]}
 */
function filesUnder(dir) {
  if (!fs.existsSync(dir)) return [];
  /** @type {string[]} */
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(full));
    else out.push(full);
  }
  return out;
}

/**
 * @param {string[]} haystacks
 * @param {string[]} secrets
 * @param {string} where
 */
function assertAbsent(haystacks, secrets, where) {
  for (const text of haystacks) {
    for (const secret of secrets) {
      assert.equal(text.includes(secret), false, `${where} leaked ${JSON.stringify(secret)}`);
    }
  }
}

/**
 * Capture everything written to stdout/stderr while the session runs.
 *
 * @returns {{ stdout: string[], stderr: string[], restore: () => void }}
 */
function captureStreams() {
  /** @type {string[]} */
  const stdout = [];
  /** @type {string[]} */
  const stderr = [];
  const stdoutStream = /** @type {{ write: (chunk: unknown) => boolean }} */ (
    /** @type {unknown} */ (process.stdout)
  );
  const stderrStream = /** @type {{ write: (chunk: unknown) => boolean }} */ (
    /** @type {unknown} */ (process.stderr)
  );
  const originalOut = stdoutStream.write.bind(process.stdout);
  const originalErr = stderrStream.write.bind(process.stderr);
  stdoutStream.write = (chunk) => {
    stdout.push(String(chunk));
    return true;
  };
  stderrStream.write = (chunk) => {
    stderr.push(String(chunk));
    return true;
  };
  return {
    stdout,
    stderr,
    restore: () => {
      stdoutStream.write = originalOut;
      stderrStream.write = originalErr;
    },
  };
}

/**
 * Read-side unsafe routes: status/snap/text/probe/cookies/storage/reqlog.
 *
 * @param {import("../../src/gate/index.mjs").GateHandle} gate
 * @param {import("../../src/gate/engine/fake.mjs").FakeEngine} engine
 * @returns {Promise<void>}
 */
async function driveReadRoutes(gate, engine) {
  assert.equal((await call(gate.port, TOKENS.agentToken, "status")).status, 200);
  assert.equal((await call(gate.port, TOKENS.agentToken, "snap")).status, 200);
  assert.equal((await call(gate.port, TOKENS.agentToken, "text")).status, 200);
  assert.equal((await call(gate.port, TOKENS.agentToken, "probe")).status, 200);
  const cookies = await call(gate.port, TOKENS.agentToken, "cookies");
  assert.equal(cookies.status, 200);
  assert.equal(cookies.text.includes(COOKIE_VALUE), true, "the unsafe route itself returns it");
  const storage = await call(gate.port, TOKENS.agentToken, "storage");
  assert.equal(storage.status, 200);
  assert.equal(storage.text.includes(STORAGE_SECRET), true);

  /** @type {import("../../src/gate/engine/fake.mjs").FakeSession} */
  const session = /** @type {import("../../src/gate/engine/fake.mjs").FakeSession} */ (
    engine.lastSession
  );
  session.emitRequest({
    url: "https://www.example.com/api/orders",
    queryKeys: ["q"],
    method: "POST",
    resourceType: "xhr",
    headerNames: ["accept", "authorization", "cookie"],
    bodyKeys: ["password", "user"],
  });
  const reqlog = await call(gate.port, TOKENS.agentToken, "reqlog?n=10&grep=orders");
  assert.equal(reqlog.status, 200);
  assert.equal(/** @type {unknown[]} */ (reqlog.json()).length, 1);
  assert.equal(reqlog.text.includes("authorization"), true);
  assert.equal(reqlog.text.includes(AUTHORIZATION), false);
}

/**
 * Write-side routes: fetch/insert/click.
 *
 * @param {import("../../src/gate/index.mjs").GateHandle} gate
 * @returns {Promise<void>}
 */
async function driveWriteRoutes(gate) {
  const fetched = await call(gate.port, TOKENS.agentToken, "fetch", {
    body: {
      url: "https://www.example.com/api/data",
      method: "POST",
      headers: { authorization: AUTHORIZATION },
      body: { query: "x" },
    },
  });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.text.includes(FETCH_SECRET), true);
  const inserted = await call(gate.port, TOKENS.agentToken, "insert", {
    body: { text: INSERT_SECRET },
  });
  assert.equal(inserted.status, 200);
  const clicked = await call(gate.port, TOKENS.agentToken, "click", {
    body: { text: "Continue" },
  });
  assert.equal(clicked.status, 200);
}

/**
 * @param {string[]} logs
 * @param {{ stdout: string[], stderr: string[], restore: () => void }} capture
 * @param {string} home
 */
function assertNoLeaks(logs, capture, home) {
  assert.ok(logs.length > 0, "the session produced logs");
  assert.equal(
    logs.some((line) => line.includes("SECURITY WARNING")),
    true,
    "the startup banner is logged",
  );
  assertAbsent(logs, SECRETS, "logger");
  assertAbsent(capture.stdout, SECRETS, "stdout");
  assertAbsent(capture.stderr, SECRETS, "stderr");
  const files = filesUnder(home);
  assert.equal(
    files.some((file) => file.endsWith("dev_log.jsonl")),
    false,
  );
  assert.equal(
    files.some((file) => file.endsWith("index.jsonl")),
    false,
  );
  for (const file of files) {
    assertAbsent([fs.readFileSync(file).toString("latin1")], SECRETS, file);
  }
}

test("a full scripted session leaks no secret into logs, stdout, stderr or the temp dir", async (t) => {
  const scripted = createScriptedPage({
    local: { session_token: STORAGE_SECRET },
    response: { status: 200, headers: { "content-type": "text/plain" }, body: FETCH_SECRET },
  });
  const { gate, fixture, engine, logs } = await startTestGate(t, {
    unsafe: true,
    page: scripted.page,
  });
  engine.options.cookies = /** @type {import("../../src/gate/engine/types.mjs").Cookie[]} */ ([
    {
      name: "sid",
      value: COOKIE_VALUE,
      domain: ".example.com",
      path: "/",
      expires: 4102444800,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    },
  ]);
  const capture = captureStreams();
  try {
    await unlockFixture(gate, TOKENS);
    await done(gate, TOKENS);
    await driveReadRoutes(gate, engine);
    await driveWriteRoutes(gate);
  } finally {
    capture.restore();
    await gate.close("test cleanup");
  }
  assertNoLeaks(logs, capture, fixture.home);
});

test("the forwarded vault key is never logged on the unlock-vaultkey path", async (t) => {
  const { gate, fixture, logs } = await startTestGate(t);
  const opened = decryptVaultWithKey(
    fs.readFileSync(path.join(fixture.vaultDir, "profile.vault")),
    PASSPHRASE,
    PROFILE_SITE_TAG,
  );
  try {
    const encoded = opened.key.toString("base64");
    const result = await call(gate.port, TOKENS.phoneToken, "unlock-vaultkey", {
      body: { vaultKey: encoded },
    });
    assert.deepEqual(result.json(), { ok: 1 });
    assertAbsent(logs, [encoded, opened.key.toString("hex")], "logger");
  } finally {
    opened.key.fill(0);
  }
});
