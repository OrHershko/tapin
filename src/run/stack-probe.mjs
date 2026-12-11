/**
 * Liveness probe for `<home>/run/stack.json` (R2-3).
 *
 * Invariants this module protects:
 * - A record whose pid is alive is NOT trusted on pid liveness alone: the pid must look like
 *   a tapin supervisor and the recorded gate port must answer the documented
 *   `GET /<token>/status` shape within 500 ms.
 * - The agent token is only sent to an address after the process identity check passed, so a
 *   recycled pid plus a stranger HTTP server sees zero requests and never receives the token.
 * - Probe failures are returned, never thrown; the caller decides the stale-record cleanup.
 * - Error/reason strings are redacted: the token (and the probe URL) never leaves this module.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";

/** Default status-probe timeout (R2-3 asks for 500 ms). */
export const PROBE_TIMEOUT_MS = 500;

/** Tokens are 24-64 hex chars (PLAN §5.7); anything else cannot be a tapin token. */
const TOKEN_RE = /^[0-9a-f]{24,64}$/i;
const STATUS_STATES = new Set(["locked", "unlocked"]);
const STATUS_AGENTS = new Set(["open", "locked"]);

/**
 * @typedef {object} ProbeDeps
 * @property {typeof fetch} [fetch] Injectable fetch.
 * @property {() => number} [now] Injectable clock (reported elapsed time only).
 * @property {number} [timeoutMs] Status-probe timeout (default 500).
 * @property {(pid: number) => boolean} [isTapinProcess] Process identity check (tests inject).
 * @property {(reason: string) => void} [onStale] Called after a stale record was cleaned up.
 */

/**
 * @typedef {object} ProbeResult
 * @property {boolean} live True only for a verified tapin gate answering status.
 * @property {string} [reason] Stable, token-free reason when live is false.
 * @property {number} [elapsedMs] Wall time spent probing.
 */

/** @param {unknown} err @returns {string} */
function errText(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * @param {string[]} argv A process command line (argv[0] is usually the node binary).
 * @returns {boolean} True for the known tapin entry points / binaries, absolute or relative.
 */
export function looksLikeTapinCmdline(argv) {
  // macOS `ps` and Windows CIM return ONE string with the arguments appended; check both the
  // whole string and its whitespace-delimited words (a path may itself contain spaces).
  const candidates = argv.flatMap((arg) => {
    const normal = String(arg).replaceAll("\\", "/").toLowerCase();
    if (normal === "" || normal.includes("\0")) return [];
    return [normal, ...normal.split(/\s+/)];
  });
  return candidates.some((normal) => {
    const base = normal.slice(normal.lastIndexOf("/") + 1).replace(/^["']+|["']+$/g, "");
    return (
      base === "tapin" ||
      base === "tapin.exe" ||
      base === "tapin.cmd" ||
      base === "tapin.bat" ||
      base.startsWith("tapin-") ||
      /(?:^|\/)src\/(?:cli\/index|run\/supervisor)\.mjs(?:$|[\s"'])/.test(normal)
    );
  });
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
 * Linux: read `/proc/<pid>/cmdline` (the supervisor runs as `node <pkg>/src/cli/index.mjs`).
 * macOS/BSD: ask `ps` for the command line. Windows: CIM through PowerShell. An unknown
 * platform or an unreadable command line fails closed.
 *
 * @param {number} pid
 * @returns {boolean}
 */
export function isTapinProcess(pid) {
  // In-process harnesses and library callers run the supervisor in this very process; the
  // recorded pid is then a tapin process by construction (the CLI never records its own pid).
  if (pid === process.pid) return true;
  if (process.platform === "linux") {
    try {
      const raw = readFileSync(`/proc/${pid}/cmdline`);
      return looksLikeTapinCmdline(raw.toString("utf8").split("\0").filter(Boolean));
    } catch {
      return false;
    }
  }
  if (process.platform === "darwin" || process.platform === "freebsd") {
    const result = spawnSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      timeout: 1000,
    });
    return result.status === 0 && looksLikeTapinCmdline([result.stdout]);
  }
  if (process.platform === "win32") {
    const cmdline = windowsCmdline(pid);
    return cmdline !== null && looksLikeTapinCmdline([cmdline]);
  }
  return false;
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
    const b = /** @type {Record<string, unknown>} */ (body);
    if (record.instanceId !== undefined && b.instanceId !== undefined) {
      if (b.instanceId !== record.instanceId) return { ok: false, reason: "instanceId mismatch" };
    }
    return { ok: true };
  } catch (err) {
    // A fetch failure message can contain the URL (and therefore the token): redact it.
    const reason = errText(err).split(token).join("[redacted]").slice(0, 200);
    return { ok: false, reason: `status probe failed: ${reason}` };
  }
}

/**
 * Probe a recorded stack: process identity first (zero requests to strangers), then the
 * authenticated status route with a 500 ms timeout.
 *
 * @param {import("./stack-file.mjs").StackFile} record
 * @param {ProbeDeps} [deps]
 * @returns {Promise<ProbeResult>}
 */
export async function probeStack(record, deps = {}) {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const identity = deps.isTapinProcess ?? isTapinProcess;
  if (!identity(record.pid)) {
    return { live: false, reason: `pid ${record.pid} is not a tapin supervisor`, elapsedMs: 0 };
  }
  let token;
  try {
    token = (await readFile(record.agentTokenFile, "utf8")).trim();
  } catch {
    return {
      live: false,
      reason: "agent token file is unreadable",
      elapsedMs: now() - startedAt,
    };
  }
  if (!TOKEN_RE.test(token)) {
    return { live: false, reason: "agent token file is malformed", elapsedMs: now() - startedAt };
  }
  const status = await fetchStatus(record, token, deps);
  return {
    live: status.ok,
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
