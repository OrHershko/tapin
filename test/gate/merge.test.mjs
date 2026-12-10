import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { createFakeEngine } from "../../src/gate/engine/index.mjs";
import { startGate } from "../../src/gate/index.mjs";
import { createLogger } from "../../src/logger.mjs";
import { PROFILE_SITE_TAG, decryptVault, encryptVault } from "../../src/vault/index.mjs";
import { PASSPHRASE, TOKENS, call, createFixture, done, removeDir } from "./support.mjs";

/** @param {string} name @param {string} value @param {string} domain */
function cookie(name, value, domain) {
  return {
    name,
    value,
    domain,
    path: "/",
    expires: 4102444800,
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
  };
}

/** @returns {{ cookies: Array<Record<string, unknown>>, origins: Array<Record<string, unknown>>, fingerprint: Record<string, unknown> }} */
function baseProfile() {
  return {
    cookies: [
      cookie("alpha-sid", "alpha-base", ".example.com"),
      cookie("beta-sid", "beta-base", "beta.test"),
    ],
    origins: [
      { origin: "https://www.example.com", localStorage: [{ name: "a", value: "1" }] },
      { origin: "https://beta.test", localStorage: [{ name: "b", value: "2" }] },
    ],
    fingerprint: {
      navigator: { userAgent: "Mozilla/5.0 Firefox/135.0", hardwareConcurrency: 8 },
      screen: { width: 1920, height: 1080 },
    },
  };
}

test("Done saves a merge: unselected sites keep their cookies/origins, selected are replaced", async (t) => {
  const fixture = createFixture({ copyVault: false });
  t.after(() => removeDir(fixture.home));
  const base = baseProfile();
  fs.writeFileSync(
    path.join(fixture.vaultDir, "profile.vault"),
    encryptVault(base, PASSPHRASE, PROFILE_SITE_TAG),
  );

  const engine = createFakeEngine();
  const gate = await startGate(fixture.boot, {
    engine,
    logger: createLogger({ sink: () => {} }),
  });
  t.after(async () => {
    await gate.close("test cleanup");
  });
  const unlock = await call(gate.port, TOKENS.phoneToken, "unlock", {
    body: { passphrase: PASSPHRASE, sites: ["beta"] },
  });
  assert.deepEqual(unlock.json(), { ok: 1 });

  const session = engine.lastSession;
  assert.ok(session);
  assert.deepEqual(
    session.storage.cookies.map((entry) => entry.name),
    ["beta-sid"],
    "only the selected site's cookie is restored",
  );
  assert.deepEqual(
    session.storage.origins.map((entry) => entry.origin),
    ["https://beta.test"],
  );
  // Simulate the owner's login updating beta's cookie and localStorage.
  session.storage.cookies[0].value = "beta-new";
  session.storage.origins[0].localStorage = [{ name: "b", value: "3" }];

  await done(gate, TOKENS);
  /** @type {{ cookies: Array<Record<string, string>>, origins: Array<Record<string, unknown>>, fingerprint: unknown }} */
  const saved = /** @type {never} */ (
    decryptVault(
      fs.readFileSync(path.join(fixture.vaultDir, "profile.vault")),
      PASSPHRASE,
      PROFILE_SITE_TAG,
    )
  );
  const byName = new Map(saved.cookies.map((entry) => [entry.name, entry.value]));
  assert.equal(byName.get("alpha-sid"), "alpha-base", "unselected cookie kept byte-for-byte");
  assert.equal(byName.get("beta-sid"), "beta-new", "selected cookie replaced");
  const origins = new Map(
    saved.origins.map((entry) => [
      String(entry.origin),
      /** @type {{ name: string, value: string }[]} */ (entry.localStorage),
    ]),
  );
  assert.deepEqual(origins.get("https://www.example.com"), [{ name: "a", value: "1" }]);
  assert.deepEqual(origins.get("https://beta.test"), [{ name: "b", value: "3" }]);
  assert.deepEqual(saved.fingerprint, base.fingerprint, "identity survives the save");
});
