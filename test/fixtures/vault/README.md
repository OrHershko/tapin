# Vault compatibility fixtures

These committed blobs pin the format-v1 on-disk layout with the fixed test passphrase
`correct horse battery staple tapin-test` and the fixed inputs recorded in `fixture-data.json`.
They were produced once by the reference implementation and are now frozen artefacts: the
generator was removed together with that implementation, and the test suite never regenerates
them.

They exist so the vault code keeps proving that:

- every committed blob (`profile.vault`, the old untagged profile, `totp.enc`, the `passkey.enc`
  wrap, `lockout.fixture` and `lockout-2fails.fixture`, which hold exact `lockout.json` bytes) is
  readable by the current `src/vault` code;
- the documented format (magic bytes, salt/IV/tag sizes, AAD, scrypt parameters and the passkey
  HKDF info constant) is the one earlier tapin versions wrote, so existing vaults and passkey
  files keep opening after an upgrade.

Salts and IVs are random by design. Tests compare the decrypted content with `fixture-data.json`,
never raw bytes. Do not edit the blobs by hand.
