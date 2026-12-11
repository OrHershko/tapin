/**
 * Private atomic file writes for the run layer (PLAN §5.7, R2-14).
 *
 * Invariants:
 * - The temp name is predictable (`<file>.<pid>.tmp`), so a symlink planted there is refused
 *   loudly (`RUN_TEMP_UNSAFE`) instead of being followed; regular leftovers are removed first.
 * - The final create uses `flag: "wx"` (never truncate/follow an existing path), then chmod
 *   0600, rename over the destination, chmod 0600 again. A destination symlink is replaced
 *   by rename, never written through.
 */

import { chmod, lstat, rename, unlink, writeFile } from "node:fs/promises";

import { TapinError } from "../errors.mjs";

/** @param {unknown} err @returns {boolean} */
function isEnoent(err) {
  return Boolean(err && typeof err === "object" && "code" in err && err.code === "ENOENT");
}

/**
 * @param {string} file
 * @param {number} [pid]
 * @returns {string} The predictable temp path used by the run writers.
 */
export function tempPathFor(file, pid = process.pid) {
  return `${file}.${pid}.tmp`;
}

/**
 * Remove a regular leftover; refuse a symlink (a same-user attacker planted it).
 * @param {string} tmp
 * @returns {Promise<void>}
 */
async function prepareTemp(tmp) {
  try {
    const info = await lstat(tmp);
    if (info.isSymbolicLink()) {
      throw new TapinError(`refusing to write through a planted symlink at ${tmp}`, {
        code: "RUN_TEMP_UNSAFE",
      });
    }
    await unlink(tmp);
  } catch (err) {
    if (isEnoent(err)) return;
    throw err;
  }
}

/**
 * Atomically write a private file.
 *
 * @param {string} file Destination path.
 * @param {string} data Text to write.
 * @param {number} [mode] File mode (default 0600).
 * @returns {Promise<void>}
 * @throws {TapinError} code RUN_TEMP_UNSAFE for a planted symlink or an existing temp file.
 */
export async function writePrivateFile(file, data, mode = 0o600) {
  const tmp = tempPathFor(file);
  await prepareTemp(tmp);
  try {
    await writeFile(tmp, data, { flag: "wx", mode });
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "EEXIST") {
      throw new TapinError(`refusing to reuse an existing temp file at ${tmp}`, {
        code: "RUN_TEMP_UNSAFE",
        cause: err,
      });
    }
    throw err;
  }
  await chmod(tmp, mode);
  await rename(tmp, file);
  await chmod(file, mode);
}
