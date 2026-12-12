import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ensureVaultDir,
  readVaultFile,
  resolveVaultFile,
  writeFileAtomic,
  writeVaultAtomic,
  writeVaultFile,
} from "../../src/vault/fs.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "tapin-vault-fs-"));
/** @param {string} dir */
const rm = (dir) => fs.rmSync(dir, { recursive: true, force: true });

test("atomic write keeps .bak, leaves no .tmp and uses 0600", () => {
  const dir = tmp();
  try {
    const file = path.join(dir, "state.vault");
    writeVaultAtomic(file, Buffer.from("one"));
    writeFileAtomic(file, Buffer.from("two"));
    assert.equal(fs.readFileSync(file, "utf8"), "two");
    assert.equal(fs.readFileSync(`${file}.bak`, "utf8"), "one");
    assert.equal(fs.existsSync(`${file}.tmp`), false);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
  } finally {
    rm(dir);
  }
});

test("an interrupted write leaves the old file and .bak intact; the next write recovers", (t) => {
  const dir = tmp();
  try {
    const file = path.join(dir, "state.vault");
    writeFileAtomic(file, Buffer.from("one"));
    writeFileAtomic(file, Buffer.from("two"));
    const injected = Object.assign(new Error("injected rename failure"), { code: "EIO" });
    const rename = t.mock.method(fs, "renameSync", () => {
      throw injected;
    });
    assert.throws(() => writeFileAtomic(file, Buffer.from("three")), { code: "EIO" });
    rename.mock.restore();
    assert.equal(fs.readFileSync(file, "utf8"), "two"); // old target survives
    assert.equal(fs.readFileSync(`${file}.bak`, "utf8"), "two"); // previous target, not half-written
    assert.equal(fs.readFileSync(`${file}.tmp`, "utf8"), "three"); // stale temp, never read
    writeFileAtomic(file, Buffer.from("four"));
    assert.equal(fs.readFileSync(file, "utf8"), "four");
    assert.equal(fs.readFileSync(`${file}.bak`, "utf8"), "two");
    assert.equal(fs.existsSync(`${file}.tmp`), false);
  } finally {
    rm(dir);
  }
});

test("a planted .tmp object is replaced, never followed; the outside target is untouched", (t) => {
  const root = tmp();
  try {
    const dir = path.join(root, "vault");
    fs.mkdirSync(dir, { mode: 0o700 });
    const outside = path.join(root, "outside.txt");
    fs.writeFileSync(outside, "outside");
    const file = path.join(dir, "profile.vault");
    const tmpPath = `${file}.tmp`;
    try {
      fs.symlinkSync(outside, tmpPath); // planted before the atomic write
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
      if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw err;
      // Windows without Developer Mode cannot create symlinks. Closest equivalent: a
      // planted .tmp directory must make the atomic write fail loudly instead of being
      // followed, and the outside target/file must stay untouched.
      t.diagnostic(`symlink privilege unavailable (${code}); planting a .tmp directory instead`);
      fs.mkdirSync(tmpPath);
      assert.throws(() => writeFileAtomic(file, Buffer.from("secret")));
      assert.equal(fs.readFileSync(outside, "utf8"), "outside", "the outside target was written");
      assert.equal(fs.existsSync(file), false, "no target file may be created");
      return;
    }
    writeFileAtomic(file, Buffer.from("secret"));
    assert.equal(fs.readFileSync(outside, "utf8"), "outside", "the symlink target was written");
    assert.equal(fs.readFileSync(file, "utf8"), "secret");
    assert.equal(fs.lstatSync(file).isSymbolicLink(), false, "the vault file became a symlink");
    assert.equal(fs.lstatSync(file).isFile(), true);
    // Windows has no POSIX permission bits (Node maps only the read-only flag to
    // 0o444/0o666), so the exact 0600 mode is asserted where the platform has it.
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally {
    rm(root);
  }
});

test("write failures remove the temp file and never touch the target", (t) => {
  const dir = tmp();
  try {
    const file = path.join(dir, "state.vault");
    writeFileAtomic(file, Buffer.from("old"));
    const write = t.mock.method(fs, "writeFileSync", () => {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    });
    try {
      assert.throws(() => writeFileAtomic(file, Buffer.from("new")), { code: "ENOSPC" });
    } finally {
      write.mock.restore();
    }
    assert.equal(fs.readFileSync(file, "utf8"), "old");
    assert.equal(fs.existsSync(`${file}.tmp`), false);
    assert.equal(fs.existsSync(`${file}.bak`), false);
  } finally {
    rm(dir);
  }
});

test("invalid atomic write arguments are typed errors", () => {
  assert.throws(() => writeFileAtomic("", Buffer.from("x")), { name: "VaultError" });
  assert.throws(() => writeFileAtomic("/tmp/vault-file", /** @type {never} */ ("text")), {
    name: "VaultError",
  });
});

test("keepBackup:false matches the lockout write (no .bak file)", () => {
  const dir = tmp();
  try {
    writeVaultFile(dir, "lockout.json", Buffer.from('{"fails":0}'), { keepBackup: false });
    writeVaultFile(dir, "lockout.json", Buffer.from('{"fails":1}'), { keepBackup: false });
    assert.equal(fs.readFileSync(path.join(dir, "lockout.json"), "utf8"), '{"fails":1}');
    assert.equal(fs.existsSync(path.join(dir, "lockout.json.bak")), false);
  } finally {
    rm(dir);
  }
});

test("vault file names are confined to the vault directory", () => {
  const dir = tmp();
  try {
    assert.equal(resolveVaultFile(dir, "profile.vault"), path.resolve(dir, "profile.vault"));
  } finally {
    rm(dir);
  }
  const badNames = ["../escape", "a/b", "a\\b", "/absolute", ".", "..", "", "C:evil", "a\0b"];
  for (const name of badNames) {
    assert.throws(() => resolveVaultFile("/tmp/vault", name), { name: "VaultError" }, name);
  }
  assert.throws(() => resolveVaultFile("", "profile.vault"), { name: "VaultError" });
  assert.throws(() => writeVaultFile("/tmp/vault", "../escape", Buffer.from("x")), {
    name: "VaultError",
  });
});

test("readVaultFile reads inside the vault and propagates ENOENT", () => {
  const dir = tmp();
  try {
    writeVaultFile(dir, "totp.enc", Buffer.from("bytes"));
    assert.equal(readVaultFile(dir, "totp.enc").toString(), "bytes");
    assert.throws(() => readVaultFile(dir, "absent.enc"), { code: "ENOENT" });
  } finally {
    rm(dir);
  }
});

test("ensureVaultDir creates nested 0700 directories and tightens existing ones", () => {
  const root = tmp();
  try {
    const dir = path.join(root, "nested", "vault");
    assert.equal(ensureVaultDir(dir), true);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
      fs.chmodSync(dir, 0o755);
      assert.equal(ensureVaultDir(dir), true);
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    }
    assert.throws(() => ensureVaultDir(""), { name: "VaultError" });
  } finally {
    rm(root);
  }
});
