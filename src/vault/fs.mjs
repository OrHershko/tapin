/**
 * Vault directory and file primitives.
 *
 * Purpose: the only write path for vault files. Every write is atomic (temp file + fsync +
 * rename) so an interrupted save never leaves a half-written vault, and the previous file is
 * kept as `<file>.bak` (except where the legacy format deliberately has no backup).
 *
 * Invariants this module protects (PLAN §4/I5):
 * - Files are created 0600 inside a directory forced to 0700 on POSIX. On win32 the legacy
 *   best-effort `icacls` restriction is kept.
 * - Names are single path components: separators, drive prefixes, "." and ".." are rejected so a
 *   caller-supplied name can never escape the vault directory.
 * - `fsync` runs before rename; the directory entry is flushed best-effort (unsupported errors on
 *   some platforms are ignored, all other errors propagate).
 * - The temp path is unlinked and re-created with O_EXCL, so a planted or racing symlink at
 *   `<file>.tmp` can never redirect the write outside the vault.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { VaultError } from "../errors.mjs";

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const DIR_FSYNC_SKIP = new Set(["EINVAL", "ENOTSUP", "EPERM", "EISDIR", "EBADF"]);

/**
 * @param {unknown} err
 * @returns {string}
 */
function errorCode(err) {
  if (err === null || typeof err !== "object") return "";
  const code = /** @type {{ code?: unknown }} */ (err).code;
  return typeof code === "string" ? code : "";
}

/**
 * @param {unknown} name
 * @returns {void}
 * @throws {VaultError} When the name is not a single safe path component.
 */
function assertSafeName(name) {
  const unsafe =
    typeof name !== "string" ||
    name.length === 0 ||
    name === "." ||
    name === ".." ||
    name.includes("\0") ||
    /[\\/:]/.test(name);
  if (unsafe) throw new VaultError("vault: invalid file name");
}

/**
 * Resolve a file inside the vault directory and reject any escape attempt.
 *
 * @param {string} dir Vault directory.
 * @param {string} name Single file name, no separators.
 * @returns {string} Absolute path.
 * @throws {VaultError} When the directory or name has an invalid shape.
 */
export function resolveVaultFile(dir, name) {
  if (typeof dir !== "string" || dir.length === 0) {
    throw new VaultError("vault: invalid directory");
  }
  assertSafeName(name);
  const base = path.resolve(dir);
  const file = path.resolve(base, name);
  if (path.dirname(file) !== base) throw new VaultError("vault: invalid file name");
  return file;
}

/**
 * Write `buf` to `<file>.tmp`, fsync it, keep the previous file as `<file>.bak`, then rename.
 *
 * @param {string} file Absolute target path.
 * @param {Buffer} buf Bytes to write.
 * @param {{ keepBackup?: boolean }} [options] `keepBackup:false` matches the legacy lockout write.
 * @returns {void}
 * @throws {VaultError} For invalid arguments.
 * @throws {NodeJS.ErrnoException} For filesystem failures (target and backup stay consistent).
 */
export function writeFileAtomic(file, buf, options = {}) {
  if (typeof file !== "string" || file.length === 0) {
    throw new VaultError("vault: invalid file name");
  }
  if (!Buffer.isBuffer(buf)) throw new VaultError("vault: invalid write payload");
  const tmp = `${file}.tmp`;
  writeAndSync(tmp, buf);
  if (options.keepBackup !== false && fs.existsSync(file)) {
    fs.copyFileSync(file, `${file}.bak`);
  }
  fs.renameSync(tmp, file);
  fsyncDirectory(path.dirname(file));
}

/**
 * @param {string} tmp
 * @param {Buffer} buf
 * @returns {void}
 */
function writeAndSync(tmp, buf) {
  // Remove a pre-existing temp path first and then open with O_EXCL: a planted or racing
  // symlink at `<file>.tmp` is unlinked (or fails the write loudly) instead of being followed.
  try {
    fs.unlinkSync(tmp);
  } catch (err) {
    if (errorCode(err) !== "ENOENT") throw err;
  }
  const fd = fs.openSync(tmp, "wx", FILE_MODE);
  try {
    fs.writeFileSync(fd, buf);
    fs.fchmodSync(fd, FILE_MODE);
    fs.fsyncSync(fd);
  } catch (err) {
    fs.closeSync(fd);
    try {
      fs.unlinkSync(tmp);
    } catch {
      // best effort: the temp file may not exist when open or write failed early
    }
    throw err;
  }
  fs.closeSync(fd);
}

/**
 * Flush a directory entry. Filesystems that do not support it report EINVAL/ENOTSUP; Windows
 * cannot open a directory as a file (EPERM/EISDIR/EBADF). Those are ignored; anything else is a
 * real error and propagates.
 *
 * @param {string} dir
 * @returns {void}
 */
function fsyncDirectory(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch (err) {
    if (!DIR_FSYNC_SKIP.has(errorCode(err))) throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Legacy name for `writeFileAtomic`, kept so extracted call sites do not need a rename. It takes
 * a full path and trusts it; callers with a caller-supplied name must use `writeVaultFile`.
 *
 * @param {string} file Absolute target path.
 * @param {Buffer} buf Bytes to write.
 * @returns {void}
 */
export function writeVaultAtomic(file, buf) {
  writeFileAtomic(file, buf);
}

/**
 * Write a named file inside the vault directory.
 *
 * @param {string} dir
 * @param {string} name
 * @param {Buffer} buf
 * @param {{ keepBackup?: boolean }} [options]
 * @returns {void}
 */
export function writeVaultFile(dir, name, buf, options = {}) {
  writeFileAtomic(resolveVaultFile(dir, name), buf, options);
}

/**
 * Read a named file inside the vault directory.
 *
 * @param {string} dir
 * @param {string} name
 * @returns {Buffer}
 */
export function readVaultFile(dir, name) {
  return fs.readFileSync(resolveVaultFile(dir, name));
}

/**
 * Create the vault directory with owner-only permissions.
 *
 * POSIX: mkdir -p and force mode 0700 (umask cannot widen it after chmod). win32: keep the legacy
 * best-effort `icacls` restriction to the current user.
 *
 * @param {string} dir
 * @returns {boolean} True on POSIX; on win32 whether `icacls` succeeded.
 * @throws {VaultError} When the directory has an invalid shape.
 */
export function ensureVaultDir(dir) {
  if (typeof dir !== "string" || dir.length === 0) {
    throw new VaultError("vault: invalid directory");
  }
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  if (process.platform === "win32") return restrictWindowsAcl(dir);
  fs.chmodSync(dir, DIR_MODE);
  return true;
}

/**
 * Legacy Windows ACL behaviour: restrict the directory to the current user, best effort.
 *
 * @param {string} dir
 * @returns {boolean}
 */
function restrictWindowsAcl(dir) {
  try {
    const user = process.env.USERNAME;
    if (!user) return false;
    const result = spawnSync("icacls", [dir, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`], {
      windowsHide: true,
      timeout: 15000,
      stdio: "ignore",
    });
    return result.status === 0;
  } catch {
    return false; // best effort by contract: a missing icacls must not block startup
  }
}
