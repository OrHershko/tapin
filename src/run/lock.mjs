/**
 * Release-style startup lock for one tapin home (R2-4).
 *
 * Invariants this module protects:
 * - `tapin start` creates `<home>/run/stack.lock` with `open(..., "wx", 0600)` and keeps the fd
 *   open; the check-then-act window between "no live stack" and "files written" is closed.
 * - A second start that hits EEXIST checks the recorded pid: a live tapin supervisor is a
 *   UsageError naming its pid, a dead/unrelated holder is a stale lock that is removed once
 *   and retried.
 * - The lock is released in the same shutdown path that removes stack.json / agent.token, so
 *   every stop path (including startup failure) leaves the run dir empty.
 */

import { closeSync, linkSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";

import { UsageError } from "../errors.mjs";
import { isTapinProcess } from "./stack-probe.mjs";
import { isPidAlive } from "./stack-file.mjs";

/** Lock file name inside `<home>/run`. */
export const STACK_LOCK_NAME = "stack.lock";

/**
 * @param {string} runDir
 * @returns {string}
 */
export function stackLockPath(runDir) {
  return path.join(runDir, STACK_LOCK_NAME);
}

/**
 * Publish the lock with its pid already present: write a private temp file, then hard-link it
 * to `stack.lock` (link is atomic and fails with EEXIST). A plain open+write leaves a window in
 * which another process reads an empty lock and wrongly removes it (observed with two real CLI
 * starts). The returned read fd is kept for the whole run.
 *
 * @param {string} file
 * @returns {number} fd of the published lock file.
 */
function publishLock(file) {
  const tmp = `${file}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  try {
    writeFileSync(tmp, `${process.pid}\n`, { mode: 0o600, flag: "wx" });
    linkSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  return openSync(file, "r");
}

/**
 * @param {string} runDir
 * @returns {number | null} The recorded pid, or null when the lock is missing/unreadable.
 */
function readLockPid(runDir) {
  try {
    const raw = readFileSync(stackLockPath(runDir), "utf8").trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} runDir
 * @param {import("./stack-probe.mjs").ProbeDeps} [deps]
 * @returns {{ live: boolean, pid: number | null }} Whether the lock is held by a tapin process.
 */
export function probeStackLock(runDir, deps = {}) {
  const pid = readLockPid(runDir);
  if (pid === null) return { live: false, pid: null };
  if (!isPidAlive(pid)) return { live: false, pid };
  const identity = deps.isTapinProcess ?? isTapinProcess;
  return { live: identity(pid), pid };
}

/**
 * @param {number} pid
 * @param {string} runDir
 * @returns {UsageError}
 */
function liveLockError(pid, runDir) {
  return new UsageError(
    `a live tapin stack already exists (pid ${pid}, ${stackLockPath(runDir)}); stop it first with: tapin close`,
  );
}

/**
 * Acquire the startup lock, keeping the returned fd open for the whole run.
 *
 * @param {string} runDir Existing `<home>/run` directory (0700).
 * @param {import("./stack-probe.mjs").ProbeDeps} [deps] Identity probe injection (tests).
 * @returns {number} Open lock fd.
 * @throws {UsageError} When a live tapin supervisor holds the lock.
 */
export function acquireStackLock(runDir, deps = {}) {
  const file = stackLockPath(runDir);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return publishLock(file);
    } catch (err) {
      if (
        !err ||
        typeof err !== "object" ||
        /** @type {NodeJS.ErrnoException} */ (err).code !== "EEXIST"
      ) {
        throw err;
      }
      const holder = probeStackLock(runDir, deps);
      if (holder.live) throw liveLockError(holder.pid ?? 0, runDir);
      // Stale holder: remove and retry once.
      rmSync(file, { force: true });
    }
  }
  const holder = probeStackLock(runDir, deps);
  throw liveLockError(holder.pid ?? 0, runDir);
}

/**
 * Release the lock: close the fd and remove the file. Safe on every stop path.
 *
 * @param {string} runDir
 * @param {number | null} fd
 * @returns {Promise<void>}
 */
export async function releaseStackLock(runDir, fd) {
  if (fd !== null) {
    try {
      closeSync(fd);
    } catch {
      // fd already closed
    }
  }
  await rm(stackLockPath(runDir), { force: true });
}
