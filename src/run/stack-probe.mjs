/**
 * Liveness probe for `<home>/run/stack.json` (R2-3, F1, F6).
 *
 * Invariants this module protects:
 * - Process identity is deterministic: the recorded pid must be alive, its platform start
 *   time must match the recorded `pidStart` (when one was recorded), and its command line
 *   must be the tapin supervisor entry point at argv[1] — not merely any argument that
 *   happens to contain a `tapin` path (F6).
 * - The agent token is only sent to an address after the process identity check passed, so a
 *   recycled pid plus a stranger HTTP server sees zero requests and never receives the token.
 * - A status probe failure of a LIVE, identity-verified stack is not evidence that the
 *   stack is gone (F1): it returns `live:true, verified:false` and the caller keeps the
 *   files. Only a dead pid or a failed identity check may delete them.
 * - Probe failures are returned, never thrown; the caller decides the stale-record cleanup.
 * - Error/reason strings are redacted: the token (and the probe URL) never leaves this module.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";

/**
 * Default status-probe timeout. The status route reads the page title, so a busy page could
 * easily exceed 500 ms; 2 s gives it room while the deterministic pid/identity checks above
 * remain the primary stale-record signal (F1).
 */
export const PROBE_TIMEOUT_MS = 2000;

/** Tokens are 24-64 hex chars (PLAN §5.7); anything else cannot be a tapin token. */
const TOKEN_RE = /^[0-9a-f]{24,64}$/i;
const STATUS_STATES = new Set(["locked", "unlocked"]);
const STATUS_AGENTS = new Set(["open", "locked"]);

/**
 * @typedef {object} ProbeDeps
 * @property {typeof fetch} [fetch] Injectable fetch.
 * @property {() => number} [now] Injectable clock (reported elapsed time only).
 * @property {number} [timeoutMs] Status-probe timeout (default 2000).
 * @property {(pid: number, pidStart?: string) => boolean} [isTapinProcess] Process identity
 *   check (tests inject; the second argument is the recorded platform start time).
 * @property {(reason: string) => void} [onStale] Called after a stale record was cleaned up.
 * @property {() => void} [beforeStaleRemove] Called after a stale lock was probed and before
 *   it is removed (the review's lock interleave test drives this hook).
 */

/**
 * @typedef {object} ProbeResult
 * @property {boolean} live True when the pid exists and is the recorded tapin supervisor.
 * @property {boolean} verified True when the gate also answered the status route as itself.
 * @property {string} [reason] Stable, token-free reason when `verified` is false.
 * @property {number} [elapsedMs] Wall time spent probing.
 */

/** @param {unknown} err @returns {string} */
function errText(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Split a whole `ps`/CIM line. Quotes group a path with spaces (the real Windows shape).
 * @param {string} line @returns {string[]}
 */
function splitCommandLine(line) {
  /** @type {string[]} */
  const tokens = [];
  let current = "";
  /** @type {string | null} */
  let quote = null;
  for (const char of line) {
    if (quote !== null) {
      if (char === quote) quote = null;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (/\s/.test(char)) {
      if (current !== "") {
        tokens.push(current);
        current = "";
      }
    } else {
      current += char;
    }
  }
  if (current !== "") tokens.push(current);
  return tokens;
}

/** @param {string} token @returns {string} */
function normaliseToken(token) {
  return token
    .replaceAll("\\", "/")
    .replace(/^["']+|["']+$/g, "")
    .toLowerCase();
}

/** @param {string} token @returns {string} */
function basename(token) {
  return token.slice(token.lastIndexOf("/") + 1);
}

/** Node binaries that may sit at argv[0] before the script path. */
const NODE_BASENAMES = new Set(["node", "node.exe", "nodejs", "nodejs.exe"]);

/**
 * True only when the script at position 1 after the node binary is the tapin supervisor:
 * `src/run/supervisor.mjs`, or `src/cli/index.mjs` with the `start` command (a long-lived
 * `tapin mcp` or `tapin status` is a different tapin process, and an argument that merely
 * contains "tapin-todo.md" is not identity at all — F6).
 *
 * @param {string[]} argv A process command line; one element may be the whole `ps`/CIM line.
 * @returns {boolean}
 */
export function looksLikeTapinCmdline(argv) {
  const raw = argv.length === 1 ? splitCommandLine(String(argv[0])) : argv.map(String);
  if (raw.length === 0) return false;
  const tokens = raw.map(normaliseToken).filter((token) => token !== "");
  if (tokens.length === 0) return false;
  let scriptIndex = NODE_BASENAMES.has(basename(tokens[0])) ? 1 : 0;
  while (scriptIndex < tokens.length && tokens[scriptIndex].startsWith("-")) scriptIndex += 1;
  const script = tokens[scriptIndex];
  if (script === undefined) return false;
  const next = tokens[scriptIndex + 1];
  const scriptBase = basename(script);
  if (["tapin", "tapin.exe", "tapin.cmd", "tapin.bat"].includes(scriptBase)) {
    return next === "start";
  }
  if (/(?:^|\/)src\/run\/supervisor\.mjs$/.test(script)) return true;
  if (/(?:^|\/)src\/cli\/index\.mjs$/.test(script)) return next === "start";
  return false;
}

/**
 * Windows has no portable `/proc`: ask CIM for the command line. `wmic` is removed from
 * current Windows, PowerShell 5.1 is always present. A failed lookup returns null and the
 * caller fails closed (a dead or unverifiable pid is never trusted).
 *
 * @param {number} pid
 * @returns {string | null}
 */
function windowsCmdline(pid) {
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
    ],
    { encoding: "utf8", timeout: 5000, windowsHide: true },
  );
  if (result.status !== 0 || typeof result.stdout !== "string") return null;
  return result.stdout.trim() || null;
}

/**
 * Linux: `/proc/<pid>/stat` field 22 (clock ticks since boot). Field 2 (comm) is
 * parenthesised and may contain spaces, so split after the LAST ")".
 *
 * @param {number} pid
 * @returns {string | null}
 */
function linuxStartTime(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = raw.lastIndexOf(")");
    if (close === -1) return null;
    const fields = raw
      .slice(close + 1)
      .trim()
      .split(/\s+/);
    // fields[0] is field 3 (state), so field 22 is fields[19].
    const value = fields[19];
    return value !== undefined && /^\d+$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

/** @param {number} pid @returns {string | null} macOS/BSD `ps -o lstart=`. */
function psStartTime(pid) {
  const result = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], {
    encoding: "utf8",
    timeout: 1000,
  });
  if (result.status !== 0 || typeof result.stdout !== "string") return null;
  const value = result.stdout.trim().replace(/\s+/g, " ");
  return value === "" ? null : value;
}

/** @param {number} pid @returns {string | null} Windows CIM `CreationDate`. */
function windowsStartTime(pid) {
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate.ToUniversalTime().ToString('o')`,
    ],
    { encoding: "utf8", timeout: 5000, windowsHide: true },
  );
  if (result.status !== 0 || typeof result.stdout !== "string") return null;
  const value = result.stdout.trim();
  return value === "" ? null : value;
}

/**
 * Platform start-time fingerprint of a pid (best effort). It is stored next to the pid so a
 * recycled pid is detected even when the new process happens to look like a supervisor. An
 * unknown platform or an unreadable value returns null; a record that HAS a start time then
 * fails closed.
 *
 * @param {number} pid
 * @returns {string | null}
 */
export function processStartTime(pid) {
  if (process.platform === "linux") return linuxStartTime(pid);
  if (process.platform === "darwin" || process.platform === "freebsd") return psStartTime(pid);
  if (process.platform === "win32") return windowsStartTime(pid);
  return null;
}

/**
 * @param {number} pid
 * @returns {string | null} The command line, or null when it cannot be read.
 */
function processCmdline(pid) {
  if (process.platform === "linux") {
    try {
      return readFileSync(`/proc/${pid}/cmdline`)
        .toString("utf8")
        .split("\0")
        .filter(Boolean)
        .join(" ");
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin" || process.platform === "freebsd") {
    const result = spawnSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      timeout: 1000,
    });
    return result.status === 0 && typeof result.stdout === "string" ? result.stdout : null;
  }
  if (process.platform === "win32") return windowsCmdline(pid);
  return null;
}

/**
 * Linux: `/proc/<pid>/cmdline`. macOS/BSD: `ps`. Windows: CIM. An unknown platform or an
 * unreadable command line fails closed.
 *
 * @param {number} pid
 * @param {string} [pidStart] Recorded start-time fingerprint; when present it must match.
 * @returns {boolean}
 */
export function isTapinProcess(pid, pidStart) {
  if (pidStart !== undefined && pidStart !== "") {
    const actual = processStartTime(pid);
    if (actual === null || actual !== pidStart) return false;
  }
  // In-process harnesses and library callers run the supervisor in this very process; the
  // recorded pid is then a tapin process by construction (the CLI never records its own pid).
  if (pid === process.pid) return true;
  const cmdline = processCmdline(pid);
  if (cmdline === null) return false;
  return looksLikeTapinCmdline([cmdline]);
}

/**
 * @param {unknown} body
 * @returns {boolean} True for the documented status shape (state + agent, docs/api.md §2.4).
 */
function isStatusPayload(body) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  const b = /** @type {Record<string, unknown>} */ (body);
  return (
    typeof b.state === "string" &&
    STATUS_STATES.has(b.state) &&
    typeof b.agent === "string" &&
    STATUS_AGENTS.has(b.agent)
  );
}

/**
 * @param {import("./stack-file.mjs").StackFile} record
 * @param {string} token
 * @param {ProbeDeps} deps
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
async function fetchStatus(record, token, deps) {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS;
  const url = `http://127.0.0.1:${record.agentPort}/${token}/status`;
  try {
    const res = await fetchImpl(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200) return { ok: false, reason: `status probe answered ${res.status}` };
    const body = /** @type {unknown} */ (await res.json());
    if (!isStatusPayload(body)) return { ok: false, reason: "status body is not a tapin status" };
    return { ok: true };
  } catch (err) {
    // A fetch failure message can contain the URL (and therefore the token): redact it.
    const reason = errText(err).split(token).join("[redacted]").slice(0, 200);
    return { ok: false, reason: `status probe failed: ${reason}` };
  }
}

/**
 * Probe a recorded stack: process identity first (zero requests to strangers), then the
 * authenticated status route with a 2 s timeout. Once the identity check passed, the pid
 * definitely exists and belongs to the recorded supervisor: a failed status probe is
 * reported as `live:true, verified:false`, never as a stale stack.
 *
 * @param {import("./stack-file.mjs").StackFile} record
 * @param {ProbeDeps} [deps]
 * @returns {Promise<ProbeResult>}
 */
export async function probeStack(record, deps = {}) {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const identity = deps.isTapinProcess ?? isTapinProcess;
  if (!identity(record.pid, record.pidStart)) {
    return {
      live: false,
      verified: false,
      reason: `pid ${record.pid} is not a tapin supervisor`,
      elapsedMs: 0,
    };
  }
  let token;
  try {
    token = (await readFile(record.agentTokenFile, "utf8")).trim();
  } catch {
    return {
      live: true,
      verified: false,
      reason: "agent token file is unreadable",
      elapsedMs: now() - startedAt,
    };
  }
  if (!TOKEN_RE.test(token)) {
    return {
      live: true,
      verified: false,
      reason: "agent token file is malformed",
      elapsedMs: now() - startedAt,
    };
  }
  const status = await fetchStatus(record, token, deps);
  return {
    live: true,
    verified: status.ok,
    ...(status.reason === undefined ? {} : { reason: status.reason }),
    elapsedMs: now() - startedAt,
  };
}

/**
 * @param {string} runDir
 * @param {string} file
 * @returns {boolean} True when `file` resolves inside `runDir`.
 */
function isInsideRun(runDir, file) {
  const relative = path.relative(runDir, path.resolve(file));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * Delete the stale record and the run-dir files it points at. Files outside `<home>/run`
 * (for example an old `--home`-relative token path) are never touched.
 *
 * @param {string} home
 * @param {import("./stack-file.mjs").StackFile} record
 * @param {string} stackPath
 * @returns {Promise<void>}
 */
export async function removeStaleRunFiles(home, record, stackPath) {
  const runDir = path.resolve(home, "run");
  const candidates = new Set([
    path.resolve(stackPath),
    path.join(runDir, "agent.token"),
    path.join(runDir, "pair_link.txt"),
  ]);
  if (typeof record.agentTokenFile === "string")
    candidates.add(path.resolve(record.agentTokenFile));
  for (const file of candidates) {
    if (!isInsideRun(runDir, file)) continue;
    await rm(file, { force: true });
  }
}
