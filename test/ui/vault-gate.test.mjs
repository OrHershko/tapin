import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  PROFILE_FILE,
  PROFILE_SITE_TAG,
  TOTP_FILE,
  decryptVaultWithRawKey,
  isLockedOut,
  lockoutState,
  readVaultFile,
  totp,
} from "../../src/vault/index.mjs";
import {
  PASSPHRASE,
  get,
  json,
  pair,
  post,
  request,
  startTestUi,
  tempVaultDir,
} from "./helpers.mjs";
import { codeAt, enroll, readProfile, readTotp } from "./vault-helpers.mjs";

test("enroll: GET exposes a memory-only secret and POST writes both encrypted files", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const { cookie } = await enroll(fx);
  const again = await get(fx.port, cookie, "enroll");
  assert.equal(again.status, 404); // enrollment closed after success
  const totpFile = readTotp(fx.vaultDir);
  assert.match(totpFile.secret, /^[A-Z2-7]{32}$/);
  assert.deepEqual(readProfile(fx.vaultDir), { cookies: [], origins: [] });
  const saltTotp = fs.readFileSync(path.join(fx.vaultDir, TOTP_FILE)).subarray(5, 21);
  const saltProfile = fs.readFileSync(path.join(fx.vaultDir, "profile.vault")).subarray(5, 21);
  assert.equal(saltTotp.equals(saltProfile), false);
  for (const name of [TOTP_FILE, "profile.vault"]) {
    const bytes = fs.readFileSync(path.join(fx.vaultDir, name));
    assert.equal(bytes.includes(Buffer.from(PASSPHRASE)), false, name);
    assert.equal(bytes.includes(Buffer.from(totpFile.secret)), false, name);
  }
});

test("enroll: GET returns the same in-memory secret and writes nothing", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  const first = await get(fx.port, cookie, "enroll");
  const second = await get(fx.port, cookie, "enroll");
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const body = json(first);
  assert.equal(body.secret, json(second).secret);
  assert.match(String(body.secret), /^[A-Z2-7]{32}$/);
  assert.match(String(body.uri), /^otpauth:\/\/totp\/tapin:session-vault\?/);
  assert.match(String(body.uri), /issuer=tapin/);
  assert.equal(fs.existsSync(path.join(fx.vaultDir, TOTP_FILE)), false);
  assert.equal(fs.existsSync(path.join(fx.vaultDir, "profile.vault")), false);
});

test("enroll: POST before GET is refused without counting a failure", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  const response = await post(fx.port, cookie, "enroll", {
    code: "123456",
    passphrase: PASSPHRASE,
    passphrase2: PASSPHRASE,
  });
  assert.equal(response.status, 403);
  assert.deepEqual(json(response), { error: "no" });
  assert.equal(lockoutState(fx.vaultDir).fails, 0);
});

test("enroll: a weak or mismatched passphrase is 400 and not counted", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  const response = await get(fx.port, cookie, "enroll");
  const secret = String(json(response).secret);
  const weak = await post(fx.port, cookie, "enroll", {
    code: totp(secret, fx.clock.now()),
    passphrase: "short",
    passphrase2: "short",
  });
  assert.equal(weak.status, 400);
  assert.deepEqual(json(weak), { error: "weak" });
  const mismatch = await post(fx.port, cookie, "enroll", {
    code: totp(secret, fx.clock.now()),
    passphrase: PASSPHRASE,
    passphrase2: `${PASSPHRASE}x`,
  });
  assert.equal(mismatch.status, 400);
  assert.equal(fx.sleepCalls.at(-1), 2500);
  assert.equal(lockoutState(fx.vaultDir).fails, 0);
});

test("enroll: a wrong code counts one failure and is padded", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  const response = await get(fx.port, cookie, "enroll");
  const secret = String(json(response).secret);
  const right = totp(secret, fx.clock.now());
  const wrong = right === "000000" ? "000001" : "000000";
  const refused = await post(fx.port, cookie, "enroll", {
    code: wrong,
    passphrase: PASSPHRASE,
    passphrase2: PASSPHRASE,
  });
  assert.equal(refused.status, 403);
  assert.deepEqual(fx.sleepCalls, [2500]);
  assert.equal(lockoutState(fx.vaultDir).fails, 1);
  assert.equal(fs.existsSync(path.join(fx.vaultDir, TOTP_FILE)), false);
});

test("unlock: code + passphrase forwards only the unwrapped vault key", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const { cookie, secret, counter } = await enroll(fx);
  fx.gate.reset();
  fx.clock.advance(30000);
  const response = await post(fx.port, cookie, "unlock", {
    code: codeAt(fx, secret, 0),
    passphrase: PASSPHRASE,
    sites: ["alpha"],
  });
  assert.equal(response.status, 200);
  assert.deepEqual(json(response), { ok: 1 });
  assert.equal(fx.sleepCalls.at(-1), 2500);
  // No request body — including parsed or raw bytes — may carry the passphrase.
  for (const record of fx.gate.requests) {
    assert.equal(record.raw.includes(PASSPHRASE), false, `passphrase leaked to ${record.route}`);
  }
  const withKey = fx.gate.requests.filter(
    (r) => typeof (/** @type {Record<string, unknown>} */ (r.body).vaultKey) === "string",
  );
  assert.equal(withKey.length, 1, "exactly one request must carry the vault key");
  const forwarded = withKey[0];
  assert.equal(forwarded.route, "unlock-vaultkey");
  assert.deepEqual(/** @type {Record<string, unknown>} */ (forwarded.body).sites, ["alpha"]);
  const key = Buffer.from(
    String(/** @type {Record<string, unknown>} */ (forwarded.body).vaultKey),
    "base64",
  );
  assert.equal(key.length, 32);
  assert.deepEqual(
    decryptVaultWithRawKey(readVaultFile(fx.vaultDir, PROFILE_FILE), key, PROFILE_SITE_TAG).obj,
    { cookies: [], origins: [] },
  );
  key.fill(0);
  assert.equal(readTotp(fx.vaultDir).lastCounter, counter + 1);
  assert.equal(fx.ui.getState().pairingClosed, true);
});

test("unlock: replaying the same code is refused and never reaches the gate", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const { cookie, secret } = await enroll(fx);
  fx.clock.advance(30000);
  const body = { code: codeAt(fx, secret, 0), passphrase: PASSPHRASE, sites: ["alpha"] };
  assert.equal((await post(fx.port, cookie, "unlock", body)).status, 200);
  fx.gate.reset();
  const replay = await post(fx.port, cookie, "unlock", body);
  assert.equal(replay.status, 403);
  assert.deepEqual(json(replay), { error: "no" });
  assert.equal(fx.gate.requests.length, 0);
  assert.equal(lockoutState(fx.vaultDir).fails, 1);
});

test("unlock: a wrong passphrase is the same refusal and failure as a wrong code", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const { cookie, secret } = await enroll(fx);
  fx.gate.reset();
  const wrongPass = await post(fx.port, cookie, "unlock", {
    code: codeAt(fx, secret, 0),
    passphrase: `${PASSPHRASE}-wrong`,
    sites: ["alpha"],
  });
  assert.equal(wrongPass.status, 403);
  assert.deepEqual(json(wrongPass), { error: "no" });
  assert.equal(fx.gate.requests.length, 0);
  assert.equal(lockoutState(fx.vaultDir).fails, 1);
  assert.equal(fx.sleepCalls.at(-1), 2500);
});

test("unlock: malformed bodies, bad sites and bad shapes each count one failure", async () => {
  const cases = [
    { code: "12345", passphrase: PASSPHRASE, sites: ["alpha"] },
    { code: "123456", passphrase: "short", sites: ["alpha"] },
    { code: "123456", passphrase: PASSPHRASE, sites: ["unknown"] },
    { code: "123456", passphrase: PASSPHRASE, sites: [] },
  ];
  for (const body of cases) {
    const fx = await startTestUi();
    try {
      const { cookie } = await enroll(fx);
      fx.gate.reset();
      const response = await post(fx.port, cookie, "unlock", body);
      assert.equal(response.status, 403, JSON.stringify(body));
      assert.equal(fx.gate.requests.length, 0);
      assert.equal(lockoutState(fx.vaultDir).fails, 1);
    } finally {
      await fx.close();
    }
  }
  const fx = await startTestUi();
  try {
    const { cookie } = await enroll(fx);
    const invalid = await post(fx.port, cookie, "unlock", "not json");
    assert.equal(invalid.status, 403);
    assert.equal(lockoutState(fx.vaultDir).fails, 1);
  } finally {
    await fx.close();
  }
});

test("lockout: three failures burn the link and persist the lockout", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const { cookie, secret } = await enroll(fx);
  const right = codeAt(fx, secret, 1);
  const wrong = right === "000000" ? "000001" : "000000";
  const body = { code: wrong, passphrase: PASSPHRASE, sites: ["alpha"] };
  for (let i = 0; i < 3; i += 1) {
    const response = await post(fx.port, cookie, "unlock", body);
    assert.equal(response.status, 403, `attempt ${i + 1}`);
  }
  const state = fx.ui.getState();
  assert.equal(state.burned, true);
  assert.equal(state.pairingClosed, true);
  assert.equal(state.sessionActive, false);
  assert.equal(lockoutState(fx.vaultDir).lockouts, 1);
  assert.ok(isLockedOut(fx.vaultDir, fx.clock.now()) > 0);
  await fx.ui.close("lockout");
  await assert.rejects(() => request(fx.port, "/open"));
  fx.clock.advance(15 * 60 * 1000);
  assert.equal(isLockedOut(fx.vaultDir, fx.clock.now()), 0);
});

test("lockout: an active lockout refuses without counting another failure", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const { cookie, secret } = await enroll(fx);
  fs.writeFileSync(
    path.join(fx.vaultDir, "lockout.json"),
    JSON.stringify({ fails: 0, until: fx.clock.now() + 60000, lockouts: 1 }),
  );
  const response = await post(fx.port, cookie, "unlock", {
    code: codeAt(fx, secret, 1),
    passphrase: PASSPHRASE,
    sites: ["alpha"],
  });
  assert.equal(response.status, 403);
  assert.equal(lockoutState(fx.vaultDir).fails, 0);
  assert.equal(fx.gate.requests.filter((r) => r.route === "unlock-vaultkey").length, 0);
});

test("lockout: GET /enroll answers 403 while locked out", async (t) => {
  const dir = tempVaultDir();
  const fx = await startTestUi({ vaultDir: dir });
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  fs.writeFileSync(
    path.join(dir, "lockout.json"),
    JSON.stringify({ fails: 0, until: fx.clock.now() + 60000, lockouts: 0 }),
  );
  const response = await get(fx.port, cookie, "enroll");
  assert.equal(response.status, 403);
});

test("unlock: gateBusy refuses a concurrent attempt but the first one completes", async (t) => {
  let blockPads = false;
  /** @type {Array<() => void>} */
  const releasePads = [];
  /** @type {Array<() => void>} */
  const padWaiters = [];
  const fx = await startTestUi({
    sleep: async () => {
      if (!blockPads) return;
      await new Promise((resolve) => {
        releasePads.push(() => resolve(undefined));
        for (const wake of padWaiters.splice(0)) wake();
      });
    },
  });
  t.after(() => fx.close());
  /**
   * Resolve as soon as `count` padded answers are waiting, with no wall-clock deadline: the
   * scrypt derivations before the pad are CPU-bound and their duration is not the property under
   * test. The node:test timeout is the only backstop.
   *
   * @param {number} count
   * @returns {Promise<void>}
   */
  async function waitForPads(count) {
    while (releasePads.length < count) {
      await new Promise((resolve) => padWaiters.push(() => resolve(undefined)));
    }
  }
  const { cookie, secret } = await enroll(fx);
  fx.gate.reset();
  fx.clock.advance(30000);
  blockPads = true;
  const first = post(fx.port, cookie, "unlock", {
    code: codeAt(fx, secret, 0),
    passphrase: PASSPHRASE,
    sites: ["alpha"],
  });
  // Two scrypt derivations (totp + profile) run before the padded answer, hence the longer wait.
  await waitForPads(1);
  const second = post(fx.port, cookie, "unlock", {
    code: codeAt(fx, secret, 0),
    passphrase: PASSPHRASE,
    sites: ["alpha"],
  });
  await waitForPads(2);
  for (const release of releasePads.splice(0)) release();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(firstResult.status, 200);
  assert.equal(secondResult.status, 403);
  assert.equal(fx.gate.requests.filter((r) => r.route === "unlock-vaultkey").length, 1);
});

test("mode: reports enrollment and never exposes secrets", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  const before = json(await get(fx.port, cookie, "mode"));
  assert.deepEqual(before, { enrolled: false, passkey: null });
  const secret = String(json(await get(fx.port, cookie, "enroll")).secret);
  await post(fx.port, cookie, "enroll", {
    code: totp(secret, fx.clock.now()),
    passphrase: PASSPHRASE,
    passphrase2: PASSPHRASE,
  });
  const after = json(await get(fx.port, cookie, "mode"));
  assert.equal(after.enrolled, true);
  assert.equal(after.passkey, null);
  assert.equal(JSON.stringify(after).includes(PASSPHRASE), false);
});

test("unlock: lockoutState fails closed on a corrupt file", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const { cookie, secret } = await enroll(fx);
  fs.writeFileSync(path.join(fx.vaultDir, "lockout.json"), "{not json");
  assert.ok(isLockedOut(fx.vaultDir, fx.clock.now()) > 0);
  const response = await post(fx.port, cookie, "unlock", {
    code: codeAt(fx, secret, 1),
    passphrase: PASSPHRASE,
    sites: ["alpha"],
  });
  assert.equal(response.status, 403);
  assert.equal(lockoutState(fx.vaultDir).until, Number.MAX_SAFE_INTEGER);
});

test("unlock: an unreachable gate counts as a failure, not a 500", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const { cookie, secret } = await enroll(fx);
  fx.clock.advance(30000);
  await fx.gate.close();
  const response = await post(fx.port, cookie, "unlock", {
    code: codeAt(fx, secret, 0),
    passphrase: PASSPHRASE,
    sites: ["alpha"],
  });
  assert.equal(response.status, 403);
  assert.deepEqual(json(response), { error: "no" });
  assert.equal(lockoutState(fx.vaultDir).fails, 1);
});
