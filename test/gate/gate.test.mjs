import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  PROFILE_SITE_TAG,
  decryptVault,
  decryptVaultWithKey,
  encryptVault,
} from "../../src/vault/index.mjs";
import {
  PASSPHRASE,
  TOKENS,
  call,
  createScriptedPage,
  createFixture,
  done,
  request,
  startTestGate,
  unlockFixture,
} from "./support.mjs";

/** @param {Record<string, unknown>} page */
function pageOptions(page) {
  return { page };
}

test("auth: unknown token is the documented text 404; roles and routes are separate", async (t) => {
  const { gate } = await startTestGate(t);
  const unknown = await request(gate.port, `/${"f".repeat(48)}/status`);
  assert.equal(unknown.status, 404);
  assert.equal(unknown.text, "not found");
  assert.match(String(unknown.headers["content-type"]), /text\/plain/);

  const noRoute = await call(gate.port, TOKENS.phoneToken, "nope");
  assert.deepEqual(noRoute.json(), { error: "route" });
  const wrongRole = await call(gate.port, TOKENS.phoneToken, "snap");
  assert.deepEqual(wrongRole.json(), { error: "route" });
  const agentDone = await call(gate.port, TOKENS.agentToken, "done", { body: {} });
  assert.deepEqual(agentDone.json(), { error: "route" });

  for (const token of [TOKENS.phoneToken, TOKENS.agentToken]) {
    const status = await call(gate.port, token, "status");
    assert.equal(status.status, 200);
    const body = /** @type {Record<string, unknown>} */ (status.json());
    assert.equal(body.state, "locked");
    assert.equal(body.agent, "locked");
    assert.deepEqual(body.sites, []);
    assert.equal(body.expiresAt, null);
    assert.equal(body.fp, null);
    assert.equal(body.doneCount, 0);
    assert.equal(body.doneAt, null);
    assert.equal(body.loggedIn, false);
  }
});

test("pair and unlock: refusals, cookie restore, status and frame", async (t) => {
  const { gate, engine } = await startTestGate(t);
  const frameLocked = await call(gate.port, TOKENS.phoneToken, "frame");
  assert.equal(frameLocked.status, 403);
  assert.deepEqual(frameLocked.json(), { error: "locked" });

  const pair = await call(gate.port, TOKENS.phoneToken, "pair", { body: {} });
  assert.deepEqual(pair.json(), { ok: 1 });
  const wrong = await call(gate.port, TOKENS.phoneToken, "unlock", {
    body: { passphrase: "this is not the passphrase" },
  });
  assert.equal(wrong.status, 403);
  assert.deepEqual(wrong.json(), { error: "no" });
  const short = await call(gate.port, TOKENS.phoneToken, "unlock", {
    body: { passphrase: "short" },
  });
  assert.deepEqual(short.json(), { error: "no" });
  await unlockFixture(gate, TOKENS);
  assert.equal(engine.lastSession?.closed, false);
  const launch = engine.calls.find((entry) => entry.method === "launch");
  assert.ok(launch);
  const options =
    /** @type {{ storageState: { cookies: unknown[] }, guard: { hostRegexes: RegExp[] } }} */ (
      launch.args[0]
    );
  assert.equal(options.storageState.cookies.length, 1, "only the selected fixture cookie restores");
  assert.equal(
    options.guard.hostRegexes.some((regex) => regex.test("beta.test")),
    true,
    "all selected sites are in the guard",
  );
  const status = await call(gate.port, TOKENS.agentToken, "status");
  const unlocked = /** @type {Record<string, unknown>} */ (status.json());
  assert.equal(unlocked.state, "unlocked");
  assert.equal(unlocked.agent, "locked", "a restored cookie never opens the agent before Done");
  assert.deepEqual(unlocked.sites, ["alpha", "beta"]);
  assert.match(String(unlocked.expiresAt), /^\d{4}-\d{2}-\d{2}T/);
  assert.match(String(unlocked.fp), /^[0-9a-f]{8}$/);
  assert.equal(unlocked.vault, true);
  await done(gate, TOKENS);
  const frame = await call(gate.port, TOKENS.phoneToken, "frame");
  assert.equal(frame.status, 200);
  assert.equal(frame.headers["content-type"], "image/jpeg");
  assert.equal(frame.headers["x-vw"], "430");
  assert.equal(frame.headers["x-vh"], "860");
  assert.ok(frame.body.length > 0);

  const snap = await call(gate.port, TOKENS.agentToken, "snap");
  assert.equal(snap.status, 200);
  assert.equal(snap.headers["content-type"], "image/jpeg");
  const text = await call(gate.port, TOKENS.agentToken, "text");
  assert.deepEqual(text.json(), { url: "https://alpha.example.com/login", text: "" });
  const again = await call(gate.port, TOKENS.phoneToken, "unlock", {
    body: { passphrase: PASSPHRASE },
  });
  assert.deepEqual(again.json(), { error: "no" });
  const pairAgain = await call(gate.port, TOKENS.phoneToken, "pair", { body: {} });
  assert.equal(pairAgain.status, 403);
  assert.deepEqual(pairAgain.json(), { error: "pairing closed" });
});

test("done saves and opens, login re-locks, done opens again", async (t) => {
  const { gate, fixture } = await startTestGate(t);
  await unlockFixture(gate, TOKENS);

  await done(gate, TOKENS);
  const afterDone = /** @type {Record<string, unknown>} */ (
    (await call(gate.port, TOKENS.agentToken, "status")).json()
  );
  assert.equal(afterDone.doneCount, 1);
  assert.match(String(afterDone.doneAt), /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(fs.existsSync(path.join(fixture.vaultDir, "profile.vault")), true);

  const login = await call(gate.port, TOKENS.phoneToken, "login", { body: {} });
  assert.deepEqual(login.json(), { ok: 1 });
  const relocked = /** @type {Record<string, unknown>} */ (
    (await call(gate.port, TOKENS.agentToken, "status")).json()
  );
  assert.equal(relocked.agent, "locked");
  assert.equal(relocked.loggedIn, false);
  const textLocked = await call(gate.port, TOKENS.agentToken, "text");
  assert.equal(textLocked.status, 403);
  assert.deepEqual(textLocked.json(), { error: "locked" });

  await done(gate, TOKENS);
  assert.equal((await call(gate.port, TOKENS.agentToken, "text")).status, 200);
});

test("unlock-vaultkey accepts the forwarded key that actually opens profile.vault", async (t) => {
  const { gate, fixture } = await startTestGate(t);
  const blob = fs.readFileSync(path.join(fixture.vaultDir, "profile.vault"));
  const opened = decryptVaultWithKey(blob, PASSPHRASE, PROFILE_SITE_TAG);
  try {
    const key = opened.key.toString("base64");
    const result = await call(gate.port, TOKENS.phoneToken, "unlock-vaultkey", {
      body: { vaultKey: key, sites: ["alpha"] },
    });
    assert.deepEqual(result.json(), { ok: 1 });
    const status = /** @type {Record<string, unknown>} */ (
      (await call(gate.port, TOKENS.agentToken, "status")).json()
    );
    assert.equal(status.state, "unlocked");
    assert.deepEqual(status.sites, ["alpha"]);
    const bad = await call(gate.port, TOKENS.phoneToken, "unlock-vaultkey", {
      body: { vaultKey: Buffer.alloc(31).toString("base64") },
    });
    assert.deepEqual(bad.json(), { error: "no" });
  } finally {
    opened.key.fill(0);
  }
});

test("missing vault, bad sites and a failed launch are generic refusals", async (t) => {
  const noVault = await startTestGate(t, { copyVault: false });
  const unlock = await call(noVault.gate.port, TOKENS.phoneToken, "unlock", {
    body: { passphrase: PASSPHRASE },
  });
  assert.equal(unlock.status, 403);
  assert.deepEqual(unlock.json(), { error: "no" });

  const { gate } = await startTestGate(t);
  const sites = await call(gate.port, TOKENS.phoneToken, "unlock", {
    body: { passphrase: PASSPHRASE, sites: ["gamma"] },
  });
  assert.deepEqual(sites.json(), { error: "no" });

  const broken = await startTestGate(t);
  broken.engine.launch = async () => {
    throw new Error("no browser today");
  };
  const failed = await call(broken.gate.port, TOKENS.phoneToken, "unlock", {
    body: { passphrase: PASSPHRASE },
  });
  assert.deepEqual(failed.json(), { error: "no" });
  const status = /** @type {Record<string, unknown>} */ (
    (await call(broken.gate.port, TOKENS.agentToken, "status")).json()
  );
  assert.equal(status.state, "locked");
  assert.deepEqual(status.sites, []);
});

test("selection limits the guard and restore to the chosen site; goto is registry-only", async (t) => {
  const { gate } = await startTestGate(t);
  await call(gate.port, TOKENS.phoneToken, "pair", { body: {} });
  const unlock = await call(gate.port, TOKENS.phoneToken, "unlock", {
    body: { passphrase: PASSPHRASE, sites: ["beta"] },
  });
  assert.deepEqual(unlock.json(), { ok: 1 });
  const status = /** @type {Record<string, unknown>} */ (
    (await call(gate.port, TOKENS.agentToken, "status")).json()
  );
  assert.deepEqual(status.sites, ["beta"]);
  assert.equal(status.agent, "locked", "no beta cookie restored, so the agent waits for done");

  const alpha = await call(gate.port, TOKENS.phoneToken, "goto", { body: { site: "alpha" } });
  assert.equal(alpha.status, 400);
  assert.deepEqual(alpha.json(), { error: "site" });
  const free = await call(gate.port, TOKENS.phoneToken, "goto", {
    body: { url: "https://www.example.com/" },
  });
  assert.deepEqual(free.json(), { error: "site" });
  const beta = await call(gate.port, TOKENS.phoneToken, "goto", { body: { site: "beta" } });
  assert.deepEqual(beta.json(), { ok: 1 });

  const navBad = await call(gate.port, TOKENS.agentToken, "nav", {
    body: { url: "https://evil.test/" },
  });
  assert.equal(navBad.status, 403, "agent still locked in this window");
  await done(gate, TOKENS);
  const navBadOpen = await call(gate.port, TOKENS.agentToken, "nav", {
    body: { url: "https://evil.test/" },
  });
  assert.equal(navBadOpen.status, 400);
  assert.deepEqual(navBadOpen.json(), { error: "host not allowed" });
  const navHttp = await call(gate.port, TOKENS.agentToken, "nav", {
    body: { url: "http://beta.test/" },
  });
  assert.deepEqual(navHttp.json(), { error: "host not allowed" });
});

test("phone actions map to the Session API; text is capped and never echoed", async (t) => {
  const scripted = createScriptedPage();
  const { gate, engine } = await startTestGate(t, pageOptions(scripted.page));
  await unlockFixture(gate, TOKENS);
  await done(gate, TOKENS);

  const tap = await call(gate.port, TOKENS.phoneToken, "tap", { body: { x: 4, y: 5 } });
  assert.deepEqual(tap.json(), { ok: 1 });
  assert.deepEqual(/** @type {{ clicks: number[][] }} */ (scripted.state).clicks, [[4, 5]]);
  const status = /** @type {Record<string, unknown>} */ (
    (await call(gate.port, TOKENS.agentToken, "status")).json()
  );
  assert.equal(status.taps, 1);

  const longText = "z".repeat(300);
  const typed = await call(gate.port, TOKENS.phoneToken, "type", {
    body: { text: longText, enter: true },
  });
  assert.deepEqual(typed.json(), { ok: 1 });
  const typeCall = engine.calls.find((entry) => entry.method === "type");
  assert.ok(typeCall);
  assert.equal(/** @type {string} */ (typeCall.args[0]).length, 200);
  assert.ok(engine.calls.some((entry) => entry.method === "press" && entry.args[0] === "Enter"));

  const key = await call(gate.port, TOKENS.phoneToken, "key", { body: { key: "Tab" } });
  assert.deepEqual(key.json(), { ok: 1 });
  const scroll = await call(gate.port, TOKENS.phoneToken, "scroll", { body: { dy: 40 } });
  assert.deepEqual(scroll.json(), { ok: 1 });
  const back = await call(gate.port, TOKENS.phoneToken, "back", { body: {} });
  assert.deepEqual(back.json(), { ok: 1 });
});

test("agent click/insert/probe: limits, host check and no submit", async (t) => {
  const scripted = createScriptedPage();
  const { gate, engine } = await startTestGate(t, pageOptions(scripted.page));
  await unlockFixture(gate, TOKENS);
  await done(gate, TOKENS);

  const click = await call(gate.port, TOKENS.agentToken, "click", {
    body: { text: "Sign in", exact: true },
  });
  assert.equal(click.status, 200);
  assert.equal(/** @type {Record<string, unknown>} */ (click.json()).ok, 1);
  const missing = await call(gate.port, TOKENS.agentToken, "click", { body: {} });
  assert.deepEqual(missing.json(), { error: "text or selector" });

  const insert = await call(gate.port, TOKENS.agentToken, "insert", {
    body: { text: "a".repeat(6000) },
  });
  assert.deepEqual(insert.json(), { ok: 1 });
  const tooLong = await call(gate.port, TOKENS.agentToken, "insert", {
    body: { text: "a".repeat(6001) },
  });
  assert.deepEqual(tooLong.json(), { error: "text" });
  const insertCalls = engine.calls.filter((entry) => entry.method === "type");
  assert.equal(/** @type {string} */ (insertCalls[insertCalls.length - 1].args[0]).length, 6000);
  const presses = engine.calls.filter(
    (entry) => entry.method === "press" && entry.args[0] === "Enter",
  ).length;
  const beforeInsert = await call(gate.port, TOKENS.agentToken, "insert", {
    body: { text: "another value" },
  });
  assert.deepEqual(beforeInsert.json(), { ok: 1 });
  assert.equal(
    engine.calls.filter((entry) => entry.method === "press" && entry.args[0] === "Enter").length,
    presses,
    "insert never submits",
  );

  const probe = await call(gate.port, TOKENS.agentToken, "probe");
  assert.equal(probe.status, 200);
  const probeBody = /** @type {Record<string, unknown>} */ (probe.json());
  assert.deepEqual(probeBody.active, { tag: "INPUT", type: "text", ph: "Email", filled: true });
});

test("click/insert are capability-gated exactly like unknown routes", async (t) => {
  const { gate } = await startTestGate(t, { input: false });
  await unlockFixture(gate, TOKENS);
  await done(gate, TOKENS);
  for (const name of ["click", "insert"]) {
    const result = await call(gate.port, TOKENS.agentToken, name, { body: { text: "x" } });
    assert.equal(result.status, 404);
    assert.deepEqual(result.json(), { error: "route" });
  }
});

test("body limit and invalid JSON match the documented wire format", async (t) => {
  const { gate } = await startTestGate(t);
  const tooLarge = await call(gate.port, TOKENS.phoneToken, "pair", {
    body: { pad: "x".repeat(20_001) },
  });
  assert.equal(tooLarge.status, 413);
  assert.deepEqual(tooLarge.json(), { error: "body too large" });
  const invalid = await call(gate.port, TOKENS.phoneToken, "pair", { body: "{not json" });
  assert.deepEqual(invalid.json(), { ok: 1 });
});

test("lock and close respond then shut down; concurrent close calls coalesce", async (t) => {
  const stops = /** @type {string[]} */ ([]);
  const { gate } = await startTestGate(t, { onStopped: (reason) => stops.push(reason) });
  const lock = await call(gate.port, TOKENS.phoneToken, "lock", { body: {} });
  assert.deepEqual(lock.json(), { ok: 1 });
  await gate.closed;
  assert.deepEqual(stops, ["lock requested"]);
  await gate.close("again");
  assert.deepEqual(stops, ["lock requested"], "shutdown is idempotent");

  const second = await startTestGate(t);
  const firstClose = second.gate.close("one");
  const secondClose = second.gate.close("two");
  assert.equal(firstClose, secondClose, "concurrent shutdowns coalesce");
  await firstClose;
  assert.equal(second.gate.closed, firstClose);
});

test("the library getState exposes the documented fields and no secrets", async (t) => {
  const { gate } = await startTestGate(t);
  await unlockFixture(gate, TOKENS);
  const state = gate.getState();
  assert.equal(state.state, "unlocked");
  assert.deepEqual(state.sites, ["alpha", "beta"]);
  assert.match(String(state.fp), /^[0-9a-f]{8}$/);
  assert.equal("vaultKey" in state, false);
  assert.equal("baseState" in state, false);
  assert.equal(JSON.stringify(state).includes(PASSPHRASE), false);
});

test("a vault encrypted for another passphrase cannot be unlocked", async (t) => {
  const fixture = createFixture({ copyVault: false });
  t.after(() => fs.rmSync(fixture.home, { recursive: true, force: true }));
  const profile = { cookies: [], origins: [], fingerprint: undefined };
  fs.writeFileSync(
    path.join(fixture.vaultDir, "profile.vault"),
    encryptVault(profile, PASSPHRASE, PROFILE_SITE_TAG),
  );
  const { startGate } = await import("../../src/gate/index.mjs");
  const { createFakeEngine } = await import("../../src/gate/engine/index.mjs");
  const { createLogger } = await import("../../src/logger.mjs");
  const gate = await startGate(fixture.boot, {
    engine: createFakeEngine(),
    logger: createLogger({ sink: () => {} }),
  });
  t.after(async () => {
    await gate.close("test cleanup");
  });
  const result = await call(gate.port, TOKENS.phoneToken, "unlock", {
    body: { passphrase: "correct horse battery staple wrong" },
  });
  assert.deepEqual(result.json(), { error: "no" });
  const decrypted = decryptVault(
    fs.readFileSync(path.join(fixture.vaultDir, "profile.vault")),
    PASSPHRASE,
    PROFILE_SITE_TAG,
  );
  assert.deepEqual(decrypted, { cookies: [], origins: [] });
});
