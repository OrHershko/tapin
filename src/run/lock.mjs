/**
 * Release-style startup lock for one tapin home (R2-4, F5, F6).
 *
 * Invariants this module protects:
 * - `tapin start` publishes `<home>/run/stack.lock` atomically (temp file + hard link) with
 *   `{pid, pidStart}` and keeps an fd open; the check-then-act window between "no live stack"
 *   and "files written" is closed.
 * - A second start that hits EEXIST checks the recorded pid, its start time and its command
 *   line: a live tapin supervisor is a UsageError naming its pid, a dead/unrelated/reused pid
 *   is a stale lock.
 * - A stale lock is removed ONLY after re-checking that the file is the same inode that was
 *   probed (lstat dev/ino before and after). Two starts racing on a stale lock therefore
 *   cannot both acquire it: the loser notices the fresh lock and refuses (F5).
 * - `releaseStackLock` removes the lock only when its content is still this process's pid and
 *   start time, so a stop path can never delete the next start's lock.
 * - The lock is released in the same shutdown path that removes stack.json / agent.token, so
 *   every stop path (including startup failure) leaves the run dir empty.
 */

import {
  closeSync,
  lstatSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";

import { UsageError } from "../errors.mjs";
import { processIdentity, processStartTime } from "./stack-probe.mjs";
import { isPidAlive } from "./stack-file.mjs";

/** Lock file name inside `<home>/run`. */
export const STACK_LOCK_NAME = "stack.lock";

/** @typedef {{ pid: number, pidStart?: string }} LockRecord */

/**
 * @param {string} runDir
 * @returns {string}
 */
export function stackLockPath(runDir) {
  return path.join(runDir, STACK_LOCK_NAME);
}

/**
 * @param {unknown} err
 * @param {string} code
 * @returns {boolean}
 */
function hasCode(err, code) {
  return Boolean(
    err &&
    typeof err === "object" &&
    "code" in err &&
    /** @type {NodeJS.ErrnoException} */ (err).code === code,
  );
}

/**
 * @param {string} file
 * @returns {import("node:fs").Stats | null}
 */
function lstatOrNull(file) {
  try {
    return lstatSync(file);
  } catch (err) {
    if (hasCode(err, "ENOENT")) return null;
    throw err;
  }
}

/**
 * Read the raw lock text, bounded: the file holds one short line.
 *
 * @param {string} file
 * @returns {string | null} null when unreadable or implausibly large
 */
function readLockText(file) {
  try {
    const raw = readFileSync(file, "utf8");
    return raw.length > 4096 ? null : raw;
  } catch {
    return null;
  }
}

/**
 * Publish the lock with its pid and start time already present: write a private temp file,
 * then hard-link it to `stack.lock` (link is atomic and fails with EEXIST). A plain
 * open+write leaves a window in which another process reads an empty lock and wrongly
 * removes it (observed with two real CLI starts). The returned read fd is kept for the run.
 *
 * @param {string} file
 * @returns {number} fd of the published lock file.
 */
function publishLock(file) {
  const tmp = `${file}.${process.pid}.tmp`;
  const start = processStartTime(process.pid);
  const record = { pid: process.pid, ...(start === null ? {} : { pidStart: start }) };
  rmSync(tmp, { force: true });
  try {
    writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: "wx" });
    linkSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  return openSync(file, "r");
}

/**
 * Read the lock record; also accepts a bare one-line pid (no start time).
 *
 * @param {string} runDir
 * @returns {LockRecord | null}
 */
function readLockRecord(runDir) {
  try {
    const raw = readFileSync(stackLockPath(runDir), "utf8").trim();
    if (raw === "") return null;
    return raw.startsWith("{") ? parseJsonLock(raw) : parsePlainPidLock(raw);
  } catch {
    return null;
  }
}

/** @param {string} raw @returns {LockRecord | null} */
function parseJsonLock(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = /** @type {Record<string, unknown>} */ (parsed);
  const pid = Number(record.pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const rawStart = record.pidStart;
  const pidStart =
    typeof rawStart === "string" && rawStart.length > 0 && rawStart.length <= 200
      ? rawStart
      : undefined;
  return pidStart === undefined ? { pid } : { pid, pidStart };
}

/** @param {string} raw @returns {LockRecord | null} A bare one-line pid (no start time recorded). */
function parsePlainPidLock(raw) {
  const pid = Number(raw);
  return Number.isInteger(pid) && pid > 0 ? { pid } : null;
}

/**
 * @param {string} runDir
 * @param {import("./stack-probe.mjs").ProbeDeps} [deps]
 * @returns {{ live: boolean, pid: number | null, unknown?: boolean }} Whether the lock is
 *   held by a tapin process. An unreadable identity counts as live (never taken over).
 */
export function probeStackLock(runDir, deps = {}) {
  const lock = readLockRecord(runDir);
  if (lock === null) return { live: false, pid: null };
  if (!isPidAlive(lock.pid)) return { live: false, pid: lock.pid };
  if (deps.identityState !== undefined) {
    const identity = deps.identityState(lock.pid, lock.pidStart);
    return {
      live: identity.state !== "mismatch",
      pid: lock.pid,
      ...(identity.state === "unknown" ? { unknown: true } : {}),
    };
  }
  if (deps.isTapinProcess !== undefined) {
    return { live: deps.isTapinProcess(lock.pid, lock.pidStart), pid: lock.pid };
  }
  const identity = processIdentity(lock.pid, lock.pidStart);
  return {
    live: identity.state !== "mismatch",
    pid: lock.pid,
    ...(identity.state === "unknown" ? { unknown: true } : {}),
  };
}

/**
 * @param {number} pid
 * @param {string} runDir
 * @param {boolean} [unknown] True when the holder exists but its identity could not be read.
 * @returns {UsageError}
 */
function liveLockError(pid, runDir, unknown = false) {
  const note = unknown ? " (its identity could not be verified; try again)" : "";
  return new UsageError(
    `a live tapin stack already exists (pid ${pid}, ${stackLockPath(runDir)})${note}; stop it first with: tapin close`,
  );
}

/** Unique name for a stale lock moved aside during takeover. */
let staleCounter = 0;

/**
 * @param {import("node:fs").Stats | null} left
 * @param {import("node:fs").Stats | null} right
 * @returns {boolean}
 */
function sameFile(left, right) {
  return left !== null && right !== null && left.dev === right.dev && left.ino === right.ino;
}

/**
 * Put a fresh lock back when the rename raced a new publisher. `link` never overwrites, so
 * an even newer lock wins and the moved copy is simply dropped.
 *
 * @param {string} file
 * @param {string} aside
 * @param {import("node:fs").Stats | null} moved
 * @returns {void}
 */
function restoreMovedLock(file, aside, moved) {
  if (moved === null) return;
  try {
    linkSync(aside, file);
  } catch (err) {
    if (!hasCode(err, "EEXIST")) throw err;
  }
  rmSync(aside, { force: true });
}

/**
 * Remove the lock only if it is still the inode we probed. The rename is atomic; a fresh lock
 * published by a racing start is put back instead of being deleted.
 *
 * Identity is the inode AND the content: a freed inode is reused immediately by the next
 * publisher on tmpfs (GitHub's runner /tmp), so dev/ino alone can match a *fresh* lock whose
 * content is another process's record.
 *
 * @param {string} file
 * @param {import("node:fs").Stats} probed
 * @param {string | null} probedRaw Text probed in that inode before the stale check.
 * @param {import("./stack-probe.mjs").ProbeDeps} deps
 * @returns {boolean} True when the probed stale file was removed.
 */
function removeProbedLock(file, probed, probedRaw, deps) {
  deps.beforeStaleRemove?.();
  if (!sameFile(lstatOrNull(file), probed)) return false;
  if (probedRaw !== null && readLockText(file) !== probedRaw) return false;
  const aside = `${file}.${process.pid}.${(staleCounter += 1)}.stale`;
  try {
    renameSync(file, aside);
  } catch (err) {
    if (hasCode(err, "ENOENT")) return false;
    throw err;
  }
  const moved = lstatOrNull(aside);
  if (!sameFile(moved, probed) || (probedRaw !== null && readLockText(aside) !== probedRaw)) {
    // The path was replaced between the lstat and the rename: leave the real holder alone.
    restoreMovedLock(file, aside, moved);
    return false;
  }
  rmSync(aside, { force: true });
  return true;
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
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return publishLock(file);
    } catch (err) {
      if (!hasCode(err, "EEXIST")) throw err;
    }
    const probed = lstatOrNull(file);
    if (probed === null) continue;
    const probedRaw = readLockText(file);
    const holder = probeStackLock(runDir, deps);
    if (holder.live) throw liveLockError(holder.pid ?? 0, runDir, holder.unknown);
    if (!removeProbedLock(file, probed, probedRaw, deps)) continue;
  }
  const holder = probeStackLock(runDir, deps);
  throw liveLockError(holder.pid ?? 0, runDir, holder.unknown);
}

/**
 * Release the lock: close the fd and remove the file only when it still belongs to this
 * process (same pid and, when recorded, same start time). Safe on every stop path.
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
  const lock = readLockRecord(runDir);
  if (lock === null || lock.pid !== process.pid) return;
  if (lock.pidStart !== undefined) {
    const ownStart = processStartTime(process.pid);
    if (ownStart === null || ownStart !== lock.pidStart) return;
  }
  await rm(stackLockPath(runDir), { force: true });
}
