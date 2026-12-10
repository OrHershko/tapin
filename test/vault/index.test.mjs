import test from "node:test";
import assert from "node:assert/strict";
import * as vault from "../../src/vault/index.mjs";

test("public surface exports the whole vault API and the frozen file names", () => {
  const names = [
    "assertNotLockedOut",
    "clearFailures",
    "decryptTotpBlob",
    "decryptVault",
    "decryptVaultWithKey",
    "decryptVaultWithRawKey",
    "deriveKey",
    "encryptTotpBlob",
    "encryptVault",
    "encryptVaultWithKey",
    "ensureVaultDir",
    "genSecretBase32",
    "isLockedOut",
    "lockoutState",
    "mergeProfileState",
    "parsePasskeyState",
    "parseSites",
    "prfWrappingKey",
    "readVaultFile",
    "recordFailure",
    "resolveVaultFile",
    "rewriteTotpBlob",
    "siteOfCookie",
    "siteOfOrigin",
    "totp",
    "unwrapVaultKey",
    "verifyTotp",
    "wrapVaultKey",
    "writeFileAtomic",
    "writeVaultAtomic",
    "writeVaultFile",
  ];
  for (const name of names) {
    assert.equal(typeof (/** @type {Record<string, unknown>} */ (vault)[name]), "function", name);
  }
  assert.deepEqual(vault.VAULT_FILE_NAMES, {
    profile: "profile.vault",
    totp: "totp.enc",
    passkey: "passkey.enc",
    lockout: "lockout.json",
  });
});

test("I5: totp salt key is not the vault key; the passkey wrap opens profile.vault", () => {
  const passphrase = "correct horse battery staple test!";
  const profile = {
    cookies: [{ name: "a", value: "b", domain: ".example.com" }],
    origins: [{ origin: "https://www.example.com", localStorage: [] }],
    fingerprint: {
      navigator: { userAgent: "Firefox/1" },
      screen: { width: 800, height: 600 },
    },
  };
  const profileBlob = vault.encryptVault(profile, passphrase, vault.PROFILE_SITE_TAG);
  const totpBlob = vault.encryptTotpBlob(
    { secret: vault.genSecretBase32(), lastCounter: 7 },
    passphrase,
  );
  const profileOpen = vault.decryptVaultWithKey(profileBlob, passphrase, "profile");
  const totpOpen = vault.decryptTotpBlob(totpBlob, passphrase);
  assert.notDeepEqual(profileOpen.salt, totpOpen.salt);
  assert.equal(profileOpen.key.equals(totpOpen.key), false); // different salts => different keys
  assert.throws(() => vault.decryptVaultWithRawKey(profileBlob, totpOpen.key, "profile"));

  const prf = Buffer.alloc(32, 7);
  const prfSalt = Buffer.alloc(32, 9);
  const kek = vault.prfWrappingKey(prf, prfSalt);
  const wrapped = vault.wrapVaultKey(kek, profileOpen.key);
  const unwrapped = vault.unwrapVaultKey(vault.prfWrappingKey(prf, prfSalt), wrapped);
  assert.ok(unwrapped.equals(profileOpen.key));
  assert.deepEqual(vault.decryptVaultWithRawKey(profileBlob, unwrapped, "profile").obj, profile);

  profileOpen.key.fill(0);
  totpOpen.key.fill(0);
  kek.fill(0);
  unwrapped.fill(0);
});
