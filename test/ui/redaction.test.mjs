import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { get, json, post, prfOutput, request, startTestUi } from "./helpers.mjs";
import { enroll, codeAt } from "./vault-helpers.mjs";
import crypto from "node:crypto";

/**
 * @param {import("./helpers.mjs").UiFixture} fx
 * @param {string} cookie
 * @param {string} secret
 * @returns {Promise<{ prf: Buffer, prfSalt: Buffer, credentialId: string, addCode: string }>}
 */
async function addPasskey(fx, cookie, secret) {
  fx.clock.advance(30000);
  const credentialId = crypto.randomBytes(24).toString("base64url");
  const prf = prfOutput();
  const prfSalt = Buffer.from("tapin-test-prf-salt-0123456789ab");
  const addCode = codeAt(fx, secret, 0);
  const response = await post(fx.port, cookie, "passkey-add", {
    code: addCode,
    passphrase: "Correct-Horse-Battery-Staple-9!",
    credentialId,
    prfOutput: prf.toString("base64"),
    prfSalt: prfSalt.toString("base64"),
    rpId: "127.0.0.1",
  });
  assert.equal(response.status, 200);
  return { prf, prfSalt, credentialId, addCode };
}

/**
 * @param {import("./helpers.mjs").UiFixture} fx
 * @param {string} cookie
 * @param {string} secret
 * @param {Buffer} prf
 * @returns {Promise<string>}
 */
async function unlockEverything(fx, cookie, secret, prf) {
  fx.clock.advance(30000);
  const unlockCode = codeAt(fx, secret, 0);
  const wrong = await post(fx.port, cookie, "unlock", {
    code: unlockCode,
    passphrase: "Wrong-Passphrase-Value-123!",
    sites: ["alpha"],
  });
  assert.equal(wrong.status, 403);
  const right = await post(fx.port, cookie, "unlock", {
    code: unlockCode,
    passphrase: "Correct-Horse-Battery-Staple-9!",
    sites: ["alpha"],
  });
  assert.equal(right.status, 200);
  const passkey = await post(fx.port, cookie, "passkey-unlock", {
    prfOutput: prf.toString("base64"),
    sites: ["alpha"],
  });
  assert.equal(passkey.status, 200);
  assert.equal((await post(fx.port, cookie, "done", {})).status, 200);
  return unlockCode;
}

test("logs: a full scripted session contains none of the secrets", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const { cookie, secret } = await enroll(fx);
  const enrollCode = codeAt(fx, secret, 0);
  const { prf, prfSalt, credentialId, addCode } = await addPasskey(fx, cookie, secret);
  const unlockCode = await unlockEverything(fx, cookie, secret, prf);

  const forwarded = fx.gate.last("unlock-vaultkey");
  assert.ok(forwarded);
  const forwardedKey = String(/** @type {{ vaultKey: string }} */ (forwarded.body).vaultKey);
  const sessionValue = cookie.split("=")[1] ?? "";
  const logs = fx.logs.join("\n");
  assert.ok(fx.logs.length > 5);
  for (const line of fx.logs) {
    assert.doesNotThrow(() => JSON.parse(line), line);
  }
  const forbidden = [
    ["pair key", "fedcba9876543210fedcba9876543210"],
    ["phone token", "0123456789abcdef0123456789abcdef"],
    ["passphrase", "Correct-Horse-Battery-Staple-9!"],
    ["wrong passphrase", "Wrong-Passphrase-Value-123!"],
    ["totp secret", secret],
    ["enroll code", enrollCode],
    ["passkey code", addCode],
    ["unlock code", unlockCode],
    ["prf output", prf.toString("base64")],
    ["prf salt", prfSalt.toString("base64")],
    ["forwarded vault key", forwardedKey],
    ["session cookie", sessionValue],
    ["credential id", credentialId],
  ];
  for (const [name, value] of forbidden) {
    assert.equal(logs.includes(String(value)), false, `${name} leaked into logs`);
  }
  assert.equal(logs.includes('"passphrase"'), false);

  for (const name of fs.readdirSync(fx.vaultDir)) {
    const file = path.join(fx.vaultDir, name);
    const bytes = fs.readFileSync(file);
    assert.equal(bytes.includes(Buffer.from("Correct-Horse-Battery-Staple-9!")), false, name);
    assert.equal(bytes.includes(Buffer.from(secret)), false, name);
  }
});

test("logs: pairing refusal reasons never include the candidate key", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const candidate = "1".repeat(32);
  await get(fx.port, "", "");
  const response = await request(fx.port, `/?k=${candidate}`);
  assert.equal(response.status, 403);
  assert.equal(fx.logs.join("\n").includes(candidate), false);
});

test("logs: response JSON never echoes the code or passphrase", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const { cookie, secret } = await enroll(fx);
  fx.clock.advance(30000);
  const response = await post(fx.port, cookie, "unlock", {
    code: codeAt(fx, secret, 0),
    passphrase: "Wrong-Passphrase-Value-123!",
    sites: ["alpha"],
  });
  assert.deepEqual(json(response), { error: "no" });
  assert.equal(response.body.includes(secret), false);
  assert.equal(response.body.includes("Wrong-Passphrase"), false);
});
