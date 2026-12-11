/**
 * Read/write of `<home>/run/stack.json`, the descriptor of a running tapin stack.
 *
 * Invariants this module protects (PLAN §5.6, §3):
 * - The agent token is NEVER stored in stack.json; only the path of the token file
 *   (`agentTokenFile`). Clients read that file fresh on every request.
 * - stack.json is mode 0600 inside a 0700 `<home>/run` directory; writes are atomic
 *   (temp file + rename) so a reader never sees a half-written descriptor.
 * - `readStackFile` returns null for a missing, malformed or stale (dead pid) file, so
 *   callers can treat "no running stack" uniformly.
 * - `--home`/`--config` resolution lazily uses `loadConfig` from `src/config.mjs` when that
 *   module exists (parallel task W2d owns it) and otherwise falls back to `TAPIN_HOME` or the
 *   platform default state dir.
 */

import { chmod, mkdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { TapinError } from "../errors.mjs";
import { writePrivateFile } from "./file-write.mjs";
import { probeStack } from "./stack-probe.mjs";
import { removeStaleRunFiles } from "./stale-cleanup.mjs";

export { probeStack };
export { isTapinProcess } from "./stack-probe.mjs";

/**
 * Shape of `<home>/run/stack.json` (PLAN §5.6).
 *
 * @typedef {object} StackFile
 * @property {number} pid Pid of the running stack (supervisor) process.
 * @property {string} [pidStart] Platform start-time fingerprint of that pid (best effort).
 * @property {number} agentPort Port of the gate (agent) HTTP server on 127.0.0.1.
 * @property {string} agentTokenFile Absolute path of the file holding the agent token.
 * @property {string} startedAt ISO timestamp of when the stack was started.
 */

/**
 * A live record returned by `readStackFile`; `verified:false` means the supervisor exists
 * (pid + identity verified) but its status probe did not answer (F1).
 *
 * @typedef {StackFile & { verified?: false }} LiveStackFile
 */

/** Keys a written stack record must have (a token value here would be a leak). */
const STACK_KEYS = ["agentPort", "agentTokenFile", "pid", "startedAt"];
/** Optional keys an existing record may carry. */
const STACK_OPTIONAL_KEYS = ["pidStart"];

/** @param {unknown} err @returns {string} */
function errMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

/** @param {string} home @returns {string} */
export function stackFilePath(home) {
  return path.join(home, "run", "stack.json");
}

/** @param {string} home @returns {string} */
function runDirPath(home) {
  return path.join(home, "run");
}

/** @param {string} msg @returns {TapinError} */
function badRecord(msg) {
  return new TapinError(msg, { code: "STACK_RECORD_INVALID" });
}

/** @param {unknown} value @throws {TapinError} */
function checkPid(value) {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw badRecord("pid must be a positive integer");
  }
}

/** @param {unknown} value @throws {TapinError} */
function checkPort(value) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw badRecord("agentPort must be an integer in 1..65535");
  }
}

/** @param {unknown} value @throws {TapinError} */
function checkTokenFile(value) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\n")) {
    throw badRecord("agentTokenFile must be a non-empty single-line path");
  }
}

/** @param {unknown} value @throws {TapinError} */
function checkStartedAt(value) {
  if (typeof value !== "string" || value.length === 0) {
    throw badRecord("startedAt must be a non-empty ISO timestamp string");
  }
}

/** @param {unknown} value @throws {TapinError} */
function checkPidStart(value) {
  if (
    value !== undefined &&
    (typeof value !== "string" || value.length === 0 || value.length > 200 || value.includes("\n"))
  ) {
    throw badRecord("pidStart must be a short single-line string");
  }
}

/**
 * @param {unknown} record
 * @returns {StackFile}
 * @throws {TapinError} When the record is not a valid stack descriptor or carries a token.
 */
function assertStackRecord(record) {
  if (typeof record !== "object" || record === null || Array.isArray(record)) {
    throw badRecord("stack record must be an object");
  }
  if ("token" in record || "agentToken" in record) {
    throw new TapinError("stack record must never contain the agent token, only agentTokenFile", {
      code: "STACK_RECORD_FORBIDDEN_FIELD",
    });
  }
  const allowed = new Set([...STACK_KEYS, ...STACK_OPTIONAL_KEYS]);
  const keys = Object.keys(record);
  for (const key of keys) {
    if (!allowed.has(key)) {
      throw badRecord(`stack record must have only the keys ${[...allowed].join(", ")}`);
    }
  }
  for (const key of STACK_KEYS) {
    if (!Object.hasOwn(record, key)) throw badRecord(`stack record is missing "${key}"`);
  }
  const r = /** @type {Record<string, unknown>} */ (record);
  checkPid(r.pid);
  checkPort(r.agentPort);
  checkTokenFile(r.agentTokenFile);
  checkStartedAt(r.startedAt);
  checkPidStart(r.pidStart);
  return /** @type {StackFile} */ (record);
}

/** @param {unknown} value @returns {boolean} */
function isStackRecord(value) {
  try {
    assertStackRecord(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Write the stack descriptor atomically with mode 0600, creating `<home>/run` (0700) first.
 *
 * @param {string} home Tapin home (vault + state) directory.
 * @param {unknown} record Descriptor; must not contain the token itself.
 * @returns {Promise<void>}
 * @throws {TapinError} On an invalid record.
 */
export async function writeStackFile(home, record) {
  const clean = assertStackRecord(record);
  const dir = runDirPath(home);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  await writePrivateFile(stackFilePath(home), `${JSON.stringify(clean, null, 2)}\n`);
}

/**
 * @param {number} pid
 * @returns {boolean} True when a process with this pid exists (EPERM counts as alive).
 */
export function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && typeof err === "object" && "code" in err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err).code;
      if (code === "ESRCH") return false;
      if (code === "EPERM") return true;
    }
    throw err;
  }
}

/**
 * @param {string} home
 * @returns {Promise<string | null>} File contents, or null when the file does not exist.
 */
async function readStackText(home) {
  try {
    return await readFile(stackFilePath(home), "utf8");
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      /** @type {NodeJS.ErrnoException} */ (err).code === "ENOENT"
    ) {
      return null;
    }
    throw err;
  }
}

/**
 * @param {string} raw
 * @param {string} home
 * @param {import("../logger.mjs").Logger} [logger]
 * @returns {StackFile | null}
 */
function parseStackText(raw, home, logger) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    logger?.debug("stack file is not valid JSON", { reason: errMessage(err) });
    return null;
  }
  if (!isStackRecord(parsed)) {
    logger?.debug("stack file has an invalid shape", { path: stackFilePath(home) });
    return null;
  }
  return parsed;
}

/**
 * Read and validate the stack descriptor; returns null when it is missing, malformed, dead
 * (no such pid) or stale (the pid is alive but is not the recorded tapin supervisor).
 *
 * A dead pid or a failed process-identity check is deterministic evidence that the stack is
 * gone: the record is removed together with `agent.token`/`pair_link.txt` inside
 * `<home>/run` after one warning; files outside that directory are never touched. A live,
 * identity-verified stack whose status probe fails is NOT removed (F1): it is returned with
 * `verified: false` so callers can retry or fall back.
 *
 * @param {string} home Tapin home directory.
 * @param {import("../logger.mjs").Logger} [logger] Optional logger for the null reasons.
 * @param {import("./stack-probe.mjs").ProbeDeps} [deps] Injectable fetch/clock/identity (tests).
 * @returns {Promise<LiveStackFile | null>}
 */
export async function readStackFile(home, logger, deps = {}) {
  const raw = await readStackText(home);
  if (raw === null) return null;
  const parsed = parseStackText(raw, home, logger);
  if (parsed === null) return null;
  if (!isPidAlive(parsed.pid)) {
    await cleanStale(home, parsed, "pid is not alive", logger, deps);
    return null;
  }
  const probe = await probeStack(parsed, deps);
  if (!probe.live) {
    await cleanStale(home, parsed, probe.reason ?? "liveness probe failed", logger, deps, probe);
    return null;
  }
  if (!probe.verified) {
    logger?.warn("tapin stack is running but did not answer the status probe", {
      reason: probe.reason ?? "status probe failed",
      path: stackFilePath(home),
      pid: parsed.pid,
      elapsedMs: probe.elapsedMs,
    });
    return { ...parsed, verified: false };
  }
  return parsed;
}

/**
 * @param {string} home
 * @param {StackFile} record
 * @param {string} reason
 * @param {import("../logger.mjs").Logger | undefined} logger
 * @param {import("./stack-probe.mjs").ProbeDeps} deps
 * @param {import("./stack-probe.mjs").ProbeResult} [probe]
 * @returns {Promise<void>}
 */
async function cleanStale(home, record, reason, logger, deps, probe) {
  logger?.warn("stale tapin stack record removed", {
    reason,
    path: stackFilePath(home),
    pid: record.pid,
    ...(probe?.elapsedMs === undefined ? {} : { elapsedMs: probe.elapsedMs }),
  });
  await removeStaleRunFiles(home, record, stackFilePath(home));
  deps.onStale?.(reason);
}

/**
 * Remove the stack descriptor (called at shutdown); a missing file is not an error.
 *
 * @param {string} home Tapin home directory.
 * @returns {Promise<void>}
 */
export async function removeStackFile(home) {
  await rm(stackFilePath(home), { force: true });
}

/**
 * Platform default home (PLAN §3): `$TAPIN_HOME` is handled by the caller; this is the
 * fallback — `%LOCALAPPDATA%/tapin` on win32, else `$XDG_STATE_HOME/tapin` or
 * `~/.local/state/tapin`.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [platform]
 * @param {string} [homedir]
 * @returns {string}
 */
export function defaultHome(
  env = process.env,
  platform = process.platform,
  homedir = os.homedir(),
) {
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.join(homedir, "AppData", "Local");
    return path.join(local, "tapin");
  }
  if (env.XDG_STATE_HOME) return path.join(env.XDG_STATE_HOME, "tapin");
  return path.join(homedir, ".local", "state", "tapin");
}

/**
 * Lazily import `src/config.mjs` (parallel task W2d owns it). The specifier is built at
 * runtime so this module also typechecks while `src/config.mjs` is still absent.
 *
 * @param {import("../logger.mjs").Logger} [logger]
 * @returns {Promise<{ loadConfig?: unknown } | null>}
 */
async function loadConfigModule(logger) {
  try {
    return await import(["..", "config.mjs"].join("/"));
  } catch (err) {
    logger?.debug("src/config.mjs not loadable; using TAPIN_HOME/default home", {
      reason: errMessage(err),
    });
    return null;
  }
}

/**
 * @param {unknown} cfg
 * @returns {string | null}
 */
function homeOfConfig(cfg) {
  if (
    cfg &&
    typeof cfg === "object" &&
    "home" in cfg &&
    typeof cfg.home === "string" &&
    cfg.home.length > 0
  ) {
    return cfg.home;
  }
  return null;
}

/**
 * Home from `src/config.mjs` when that module exists; null when it does not or fails.
 *
 * @param {string | undefined} config Explicit `--config` path, if given.
 * @param {NodeJS.ProcessEnv} env
 * @param {import("../logger.mjs").Logger} [logger]
 * @returns {Promise<string | null>}
 */
async function homeFromConfig(config, env, logger) {
  const mod = await loadConfigModule(logger);
  if (!mod || typeof mod.loadConfig !== "function") return null;
  try {
    const cfg = await /** @type {(opts: unknown) => unknown} */ (mod.loadConfig)({
      configPath: config ?? null,
      env,
    });
    return homeOfConfig(cfg);
  } catch (err) {
    logger?.debug("loadConfig failed; using TAPIN_HOME/default home", { reason: errMessage(err) });
    return null;
  }
}

/**
 * Resolve the tapin home directory: explicit `--home` > config file home (if `src/config.mjs`
 * exists) > `$TAPIN_HOME` > platform default.
 *
 * @param {object} [options]
 * @param {string} [options.home] Explicit `--home` value.
 * @param {string} [options.config] Explicit `--config` value.
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {import("../logger.mjs").Logger} [options.logger]
 * @returns {Promise<string>}
 */
export async function resolveHome({ home, config, env = process.env, logger } = {}) {
  if (typeof home === "string" && home.length > 0) return path.resolve(home);
  const fromConfig = await homeFromConfig(config, env, logger);
  if (fromConfig) return path.resolve(fromConfig);
  if (typeof env.TAPIN_HOME === "string" && env.TAPIN_HOME.length > 0)
    return path.resolve(env.TAPIN_HOME);
  return defaultHome(env);
}
