/**
 * Windows process lookup for the stack identity probe (F6, W13).
 *
 * Invariants this module protects:
 * - One `powershell.exe`/CIM call returns BOTH the command line and the creation time, so an
 *   identity check never pays for two cold PowerShell starts.
 * - Liveness is decided by `process.kill(pid, 0)` (no shell); CIM is only queried for a pid
 *   that exists.
 * - Answers are cached per pid for a short TTL (the current process for its lifetime); the
 *   TTL bounds the window in which a reused pid could be answered from the old process.
 * - A missing, failed, timed-out or unparseable answer yields null fields ("unknown"). The
 *   caller must never treat that as a mismatch.
 */

import { spawnSync } from "node:child_process";

/** A live pid's command line and start time cannot change; only pid reuse is time-sensitive. */
const INFO_TTL_MS = 2000;
const INFO_CACHE_MAX = 64;

/**
 * @typedef {object} WindowsProcessInfo
 * @property {number} at When the lookup happened (`Date.now()`).
 * @property {string | null} cmdline The full command line, or null when unreadable.
 * @property {string | null} start CIM `CreationDate` as an ISO string, or null.
 */

/** @type {Map<number, WindowsProcessInfo>} */
const cache = new Map();

/**
 * Cheap liveness check that never starts a shell. EPERM means the process exists but is not
 * ours; any other error (ESRCH, EINVAL for an invalid pid) means it does not.
 *
 * @param {number} pid
 * @returns {boolean}
 */
function pidExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && typeof err === "object" && "code" in err) {
      return /** @type {NodeJS.ErrnoException} */ (err).code === "EPERM";
    }
    return false;
  }
}

/**
 * Parse the JSON emitted by `ConvertTo-Json`. Anything unexpected is null, never a mismatch.
 *
 * @param {string} raw
 * @returns {{ cmdline: string | null, start: string | null } | null}
 */
function parseInfo(raw) {
  if (raw === "") return null;
  let parsed;
  try {
    parsed = /** @type {unknown} */ (JSON.parse(raw));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = /** @type {{ c?: unknown, t?: unknown }} */ (parsed);
  const cmdline = typeof record.c === "string" && record.c.trim() !== "" ? record.c.trim() : null;
  const start = typeof record.t === "string" && record.t.trim() !== "" ? record.t.trim() : null;
  return { cmdline, start };
}

/**
 * One PowerShell invocation answers both questions. `wmic` is removed from current Windows
 * and `tasklist` exposes neither field, so PowerShell 5.1 is the only no-dependency route.
 *
 * @param {number} pid
 * @returns {string}
 */
function cimCommand(pid) {
  return [
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}";`,
    "if ($null -ne $p) {",
    "ConvertTo-Json -Compress -InputObject ([pscustomobject]@{",
    "c = $p.CommandLine;",
    "t = $p.CreationDate.ToUniversalTime().ToString('o')",
    "})",
    "}",
  ].join(" ");
}

/**
 * Store a lookup result, evicting at most one foreign entry. This process's own record is
 * never evicted: releaseStackLock relies on a stable own start time at shutdown and must not
 * re-probe (and possibly fail) then.
 *
 * @param {number} pid
 * @param {WindowsProcessInfo} info
 * @returns {WindowsProcessInfo}
 */
function remember(pid, info) {
  if (cache.size >= INFO_CACHE_MAX) {
    for (const key of cache.keys()) {
      if (key === process.pid) continue;
      cache.delete(key);
      break;
    }
  }
  cache.set(pid, info);
  return info;
}

/**
 * @param {number} pid
 * @returns {WindowsProcessInfo}
 */
export function windowsProcessInfo(pid) {
  const now = Date.now();
  const cached = cache.get(pid);
  const fresh = cached !== undefined && now - cached.at <= INFO_TTL_MS;
  // A successful lookup of our own start time is valid for the whole process lifetime; a
  // failed one is retried after the TTL so one cold-PowerShell failure cannot degrade every
  // later record this process writes.
  const ownStartKnown = pid === process.pid && cached !== undefined && cached.start !== null;
  if (fresh || ownStartKnown) return cached;
  /** @type {WindowsProcessInfo} */
  const info = { at: now, cmdline: null, start: null };
  if (pidExists(pid)) {
    const result = spawnSync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", cimCommand(pid)],
      { encoding: "utf8", timeout: 5000, windowsHide: true },
    );
    const parsed =
      result.status === 0 && typeof result.stdout === "string"
        ? parseInfo(result.stdout.trim())
        : null;
    if (parsed !== null) {
      info.cmdline = parsed.cmdline;
      info.start = parsed.start;
    }
  }
  return remember(pid, info);
}
