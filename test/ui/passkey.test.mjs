import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  PROFILE_SITE_TAG,
  decryptVaultWithRawKey,
  deriveKey,
  lockoutState,
  readVaultFile,
} from "../../src/vault/index.mjs";
import { PASSPHRASE, get, json, pair, post, prfOutput, startTestUi } from "./helpers.mjs";
import { codeAt, enroll } from "./vault-helpers.mjs";

/**
 * @param {import("./helpers.mjs").UiFixture} fx
 * @param {string} cookie
 * @param {string} secret
 * @param {Record<string, unknown>} [overrides]
 * @returns {Promise<import("./helpers.mjs").ClientResponse>}
 */
function addPasskey(fx, cookie, secret, overrides = {}) {
  return post(fx.port, cookie, "passkey-add", {
    code: codeAt(fx, secret, 0),
    passphrase: PASSPHRASE,
    credentialId: crypto.randomBytes(24).toString("base64url"),
    prfOutput: prfOutput().toString("base64"),
    prfSalt: Buffer.from("tapin-test-prf-salt-0123456789ab").toString("base64"),
    rpId: "127.0.0.1",
    ...overrides,
  });
}

/**
 * @param {import("./helpers.mjs").UiFixture} fx
 * @returns {Promise<{ cookie: string, secret: string }>}
 */
async function enrolledAndAdvanced(fx) {
  const { cookie, secret } = await enroll(fx);
  fx.clock.advance(30000);
  return { cookie, secret };
}

test("passkey-add: requires both factors, writes the frozen JSON shape and updates mode", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const { cookie, secret } = await enrolledAndAdvanced(fx);
  const credentialId = crypto.randomBytes(24).toString("base64url");
  const add = await addPasskey(fx, cookie, secret, { credentialId });
  assert.equal(add.status, 200);
  assert.deepEqual(json(add), { ok: 1 });
  assert.equal(fx.sleepCalls.at(-1), 2500);
  const file = path.join(fx.vaultDir, "passkey.enc");
  assert.equal(fs.existsSync(file), true);
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(state.v, 1);
  assert.equal(state.credentialId, credentialId);
  assert.equal(state.rpId, "127.0.0.1");
  assert.equal(typeof state.prfSalt, "string");
  assert.equal(Buffer.from(state.wrap, "base64").length, 60);
  assert.equal(state.counter, 0);
  assert.match(state.createdAt, /^\d{4}-\d{2}-\d{2}T/);
});

test("passkey-add: mode exposes only the public passkey fields", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const { cookie, secret } = await enrolledAndAdvanced(fx);
  const credentialId = crypto.randomBytes(24).toString("base64url");
  assert.equal((await addPasskey(fx, cookie, secret, { credentialId })).status, 200);
  const mode = json(await get(fx.port, cookie, "mode"));
  assert.equal(mode.enrolled, true);
  assert.deepEqual(Object.keys(/** @type {Record<string, unknown>} */ (mode.passkey)).sort(), [
    "credentialId",
    "prfSalt",
    "rpId",
  ]);
  assert.equal(/** @type {Record<string, unknown>} */ (mode.passkey).credentialId, credentialId);
  assert.equal(JSON.stringify(mode).includes("wrap"), false);
});

test("passkey-add: a wrong code, wrong passphrase or replay is refused", async () => {
  /** @type {Array<{ name: string, make: (fx: import("./helpers.mjs").UiFixture, secret: string) => Record<string, unknown> }>} */
  const cases = [
    { name: "wrong code", make: () => ({ code: "000000" }) },
    {
      name: "wrong passphrase",
      make: (fx, secret) => ({
        code: codeAt(fx, secret, 0),
        passphrase: `${PASSPHRASE}-wrong`,
      }),
    },
    { name: "replay", make: (fx, secret) => ({ code: codeAt(fx, secret, -1) }) },
  ];
  for (const item of cases) {
    const fx = await startTestUi();
    try {
      const { cookie, secret } = await enrolledAndAdvanced(fx);
      const response = await addPasskey(fx, cookie, secret, item.make(fx, secret));
      assert.equal(response.status, 403, item.name);
      assert.deepEqual(json(response), { error: "no" });
      assert.equal(lockoutState(fx.vaultDir).fails, 1);
      assert.equal(fs.existsSync(path.join(fx.vaultDir, "passkey.enc")), false);
    } finally {
      await fx.close();
    }
  }
});

test("passkey-add: credentialId, PRF size, salt size and rpId are validated", async () => {
  const cases = [
    { credentialId: "short" },
    { prfOutput: Buffer.alloc(31).toString("base64") },
    { prfSalt: Buffer.alloc(8).toString("base64") },
    { rpId: "evil.example" },
    { rpId: "not a host!" },
    { prfOutput: "!!" },
  ];
  for (const overrides of cases) {
    const fx = await startTestUi();
    try {
      const { cookie, secret } = await enrolledAndAdvanced(fx);
      const response = await addPasskey(fx, cookie, secret, overrides);
      assert.equal(response.status, 403, JSON.stringify(overrides));
      assert.equal(fs.existsSync(path.join(fx.vaultDir, "passkey.enc")), false);
    } finally {
      await fx.close();
    }
  }
});

test("passkey-add: refuses without an enrolled profile", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  const response = await addPasskey(fx, cookie, "AAAA");
  assert.equal(response.status, 403);
  assert.equal(fs.existsSync(path.join(fx.vaultDir, "passkey.enc")), false);
});

test("passkey-unlock: forwards the unwrapped key that actually opens profile.vault", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const { cookie, secret } = await enrolledAndAdvanced(fx);
  assert.equal((await addPasskey(fx, cookie, secret)).status, 200);
  fx.clock.advance(30000);
  fx.gate.reset();
  const response = await post(fx.port, cookie, "passkey-unlock", {
    prfOutput: prfOutput().toString("base64"),
    sites: ["alpha"],
    counter: 3,
  });
  assert.equal(response.status, 200);
  assert.equal(fx.sleepCalls.at(-1), 2500);
  const forwarded = fx.gate.last("unlock-vaultkey");
  assert.ok(forwarded);
  const body = /** @type {{ vaultKey: string, sites: string[] }} */ (forwarded.body);
  assert.deepEqual(body.sites, ["alpha"]);
  const key = Buffer.from(body.vaultKey, "base64");
  assert.equal(key.length, 32);
  const blob = readVaultFile(fx.vaultDir, "profile.vault");
  assert.deepEqual(decryptVaultWithRawKey(blob, key, PROFILE_SITE_TAG).obj, {
    cookies: [],
    origins: [],
  });
  const derived = deriveKey(PASSPHRASE, blob.subarray(5, 21));
  assert.ok(key.equals(derived));
  derived.fill(0);
  assert.equal(fx.ui.getState().pairingClosed, true);
  const state = JSON.parse(fs.readFileSync(path.join(fx.vaultDir, "passkey.enc"), "utf8"));
  assert.equal(state.counter, 3);
});

test("passkey-unlock: a wrong PRF is one generic failure and never reaches the gate", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const { cookie, secret } = await enrolledAndAdvanced(fx);
  assert.equal((await addPasskey(fx, cookie, secret)).status, 200);
  fx.clock.advance(30000);
  fx.gate.reset();
  const wrong = await post(fx.port, cookie, "passkey-unlock", {
    prfOutput: prfOutput("different").toString("base64"),
    sites: ["alpha"],
  });
  assert.equal(wrong.status, 403);
  assert.deepEqual(json(wrong), { error: "no" });
  assert.equal(fx.gate.requests.length, 0);
  assert.equal(lockoutState(fx.vaultDir).fails, 1);
  assert.equal(fx.sleepCalls.at(-1), 2500);
});

test("passkey-unlock: a successful unlock clears earlier consecutive failures", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const { cookie, secret } = await enrolledAndAdvanced(fx);
  assert.equal((await addPasskey(fx, cookie, secret)).status, 200);
  fx.clock.advance(30000);
  assert.equal(
    (
      await post(fx.port, cookie, "passkey-unlock", {
        prfOutput: prfOutput("nope").toString("base64"),
        sites: ["alpha"],
      })
    ).status,
    403,
  );
  assert.equal(lockoutState(fx.vaultDir).fails, 1);
  assert.equal(
    (
      await post(fx.port, cookie, "passkey-unlock", {
        prfOutput: prfOutput().toString("base64"),
        sites: ["alpha"],
      })
    ).status,
    200,
  );
  assert.equal(lockoutState(fx.vaultDir).fails, 0);
});

test("passkey-unlock: malformed PRF/sites and missing state are refused", async () => {
  const fx = await startTestUi();
  try {
    const { cookie, secret } = await enrolledAndAdvanced(fx);
    assert.equal((await addPasskey(fx, cookie, secret)).status, 200);
    fx.clock.advance(30000);
    for (const body of [
      { prfOutput: "", sites: ["alpha"] },
      { prfOutput: prfOutput().toString("base64"), sites: ["unknown"] },
      { prfOutput: prfOutput().toString("base64"), sites: [] },
    ]) {
      const response = await post(fx.port, cookie, "passkey-unlock", body);
      assert.equal(response.status, 403, JSON.stringify(body));
    }
  } finally {
    await fx.close();
  }
  const empty = await startTestUi();
  try {
    const { cookie } = await enroll(empty);
    const response = await post(empty.port, cookie, "passkey-unlock", {
      prfOutput: prfOutput().toString("base64"),
      sites: ["alpha"],
    });
    assert.equal(response.status, 403);
  } finally {
    await empty.close();
  }
});

test("passkey-remove: code + passphrase delete the file and mode falls back", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const { cookie, secret } = await enrolledAndAdvanced(fx);
  assert.equal((await addPasskey(fx, cookie, secret)).status, 200);
  fx.clock.advance(30000);
  const removed = await post(fx.port, cookie, "passkey-remove", {
    code: codeAt(fx, secret, 0),
    passphrase: PASSPHRASE,
  });
  assert.equal(removed.status, 200);
  assert.equal(fs.existsSync(path.join(fx.vaultDir, "passkey.enc")), false);
  const mode = json(await get(fx.port, cookie, "mode"));
  assert.equal(mode.passkey, null);
});

test("passkey-remove: a wrong code is refused and counted", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const { cookie, secret } = await enrolledAndAdvanced(fx);
  assert.equal((await addPasskey(fx, cookie, secret)).status, 200);
  fx.clock.advance(30000);
  const wrong = await post(fx.port, cookie, "passkey-remove", {
    code: "000000",
    passphrase: PASSPHRASE,
  });
  assert.equal(wrong.status, 403);
  assert.equal(fs.existsSync(path.join(fx.vaultDir, "passkey.enc")), true);
  assert.equal(lockoutState(fx.vaultDir).fails, 1);
});

test("passkey: wrong PRF and wrong code produce the same generic error", async () => {
  const passFx = await startTestUi();
  const codeFx = await startTestUi();
  try {
    const a = await enroll(passFx);
    passFx.clock.advance(30000);
    const wrongPass = await post(passFx.port, a.cookie, "unlock", {
      code: codeAt(passFx, a.secret, 0),
      passphrase: `${PASSPHRASE}-wrong`,
      sites: ["alpha"],
    });
    const b = await enroll(codeFx);
    codeFx.clock.advance(30000);
    const wrongCode = await post(codeFx.port, b.cookie, "unlock", {
      code: "000000",
      passphrase: PASSPHRASE,
      sites: ["alpha"],
    });
    assert.equal(wrongPass.status, 403);
    assert.equal(wrongCode.status, 403);
    assert.deepEqual(json(wrongPass), json(wrongCode));
    assert.deepEqual(json(wrongPass), { error: "no" });
  } finally {
    await passFx.close();
    await codeFx.close();
  }
});

test("passkey: a full wrong-PRF lockout burns the pairing like a wrong code", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const { cookie, secret } = await enrolledAndAdvanced(fx);
  assert.equal((await addPasskey(fx, cookie, secret)).status, 200);
  fx.clock.advance(30000);
  for (let i = 0; i < 3; i += 1) {
    const response = await post(fx.port, cookie, "passkey-unlock", {
      prfOutput: prfOutput(`wrong-${i}`).toString("base64"),
      sites: ["alpha"],
    });
    assert.equal(response.status, 403, `attempt ${i + 1}`);
  }
  assert.equal(fx.ui.getState().burned, true);
  assert.equal(fx.ui.getState().pairingClosed, true);
});

test("passkey-unlock: an unreachable gate counts as a failure, not a 500", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const { cookie, secret } = await enrolledAndAdvanced(fx);
  assert.equal((await addPasskey(fx, cookie, secret)).status, 200);
  fx.clock.advance(30000);
  await fx.gate.close();
  const response = await post(fx.port, cookie, "passkey-unlock", {
    prfOutput: prfOutput().toString("base64"),
    sites: ["alpha"],
  });
  assert.equal(response.status, 403);
  assert.equal(lockoutState(fx.vaultDir).fails, 1);
});
