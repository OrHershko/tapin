# Vault compatibility fixtures

These blobs were written by the read-only legacy implementation (`legacy/remote_vault.mjs`) with
the fixed test passphrase `correct horse battery staple tapin-test` and the fixed inputs recorded
in `fixture-data.json`.

They exist so the vault extraction can prove two properties:

- every committed blob (`profile.vault`, the old untagged profile, `totp.enc`, the `passkey.enc`
  wrap, `lockout.fixture` and `lockout-2fails.fixture` which hold the exact legacy
  `lockout.json` bytes) is still readable by the new `src/vault` code;
- the new code still writes blobs that the legacy implementation can read (the generator checks
  this direction and prints its result).

`generate-from-legacy.mjs` is **dev-only**: it is not imported by the test suite and not shipped.
Re-run it from the repository root after changing either implementation:

```sh
node test/fixtures/vault/generate-from-legacy.mjs
```

Salts and IVs are random by design, so a re-run rewrites the committed blobs with fresh
randomness. Tests compare the decrypted content with `fixture-data.json`, never raw bytes. Do not
edit the blobs by hand.
