/**
 * Gate process entry point and stdin/stdout protocol (PLAN §5.7).
 *
 * Purpose: read ONE boot-message line from stdin, validate it, build a real engine lazily,
 * start the gate and translate the lifecycle into the three allowed stdout events.
 *
 * Invariants this module protects:
 * - stdout carries only `{"event":"ready","port":n}` and `{"event":"stopped","reason":...}`
 *   JSON lines; logs go to stderr through the logger;
 * - the boot message is never read from argv or env, and secrets are never echoed;
 * - stdin EOF after a successful boot means the supervisor died: orderly shutdown;
 * - exit codes: 0 clean, 2 invalid boot message, 1 runtime failure;
 * - a SIGKILLed supervisor leaves our stdout/stderr pipes without a reader: the first write
 *   then fails with EPIPE. The stream `error` listeners below mark the streams dead instead
 *   of letting the error become an uncaughtException that logs to the same broken stream and
 *   spins forever; the stop path therefore never depends on logging or on a stdout write.
 */

/* eslint-disable n/no-process-exit -- this process entry point owns the documented exit codes */

import { ConfigError, serializeError } from "../errors.mjs";
import { createLogger } from "../logger.mjs";
import { BootError, validateBootMessage } from "./boot.mjs";
import { createEngine } from "./engine/index.mjs";
import { startGate } from "./index.mjs";

const MAX_BOOT_BYTES = 256 * 1024;
/**
 * Force-exit bound for the whole stop path: if the real shutdown or the `stopped` write hangs,
 * this unref'd timer ends the process, so a dead supervisor can never leave the child (and
 * its port) behind.
 */
const FORCE_EXIT_MS = 2000;
const logger = createLogger();

/** @type {import("./index.mjs").GateHandle | null} */
let gate = null;
let booted = false;
let stopping = false;
let stoppedCalled = false;
let endSeen = false;
let runtimeFailed = false;
let buffered = "";
let stdoutDead = false;
let exited = false;
/** @type {NodeJS.Timeout | null} */
let forceExitTimer = null;

// The supervisor's death (SIGKILL) closes the read end of our stdout pipe; the next write
// fails with EPIPE. Mark the stream dead instead of throwing: every later write is a no-op.
process.stdout.on("error", () => {
  stdoutDead = true;
});

/**
 * The one guarded exit of this process: it cannot throw and it runs at most once.
 *
 * @param {number} code
 * @returns {void}
 */
function exitNow(code) {
  if (exited) return;
  exited = true;
  if (forceExitTimer) clearTimeout(forceExitTimer);
  try {
    process.exit(code);
  } catch {
    // process.exit does not throw; if it ever did, fall back to the exit code so the
    // process still ends instead of re-entering any handler.
    process.exitCode = code;
  }
}

/**
 * Arm the force-exit fallback that guarantees the process ends even if shutdown hangs.
 *
 * @param {number} code
 * @returns {void}
 */
function armForceExit(code) {
  if (forceExitTimer) return;
  forceExitTimer = setTimeout(() => exitNow(code), FORCE_EXIT_MS);
  forceExitTimer.unref();
}

/**
 * Best-effort stdout event write; never throws (a dead pipe is marked and skipped).
 *
 * @param {string} line
 * @returns {void}
 */
function writeStdoutLine(line) {
  if (stdoutDead || process.stdout.destroyed) return;
  try {
    process.stdout.write(line);
  } catch {
    stdoutDead = true;
  }
}

/**
 * @param {unknown} error
 * @param {number} code
 * @returns {void}
 */
function fail(error, code) {
  logger.error("gate boot failed", { error: serializeError(error) });
  exitNow(code);
}

/**
 * Build the configured engine without importing a browser module until the first launch.
 * This keeps startup fast and keeps tests that only exercise the protocol browser-free.
 *
 * @param {string} name
 * @returns {import("./engine/types.mjs").Engine}
 */
function lazyEngine(name) {
  return {
    name,
    async launch(options) {
      const playwright = await import("playwright-core");
      /** @type {import("./engine/types.mjs").EngineDeps} */
      const deps = {
        playwright: /** @type {import("./engine/types.mjs").PlaywrightModule} */ (
          /** @type {unknown} */ (playwright)
        ),
        logger,
      };
      if (name === "camoufox") {
        deps.camoufox = /** @type {import("./engine/types.mjs").CamoufoxModule} */ (
          /** @type {unknown} */ (await import("camoufox-js"))
        );
      }
      return createEngine(name, deps).launch(options);
    },
  };
}

/**
 * Emit the final `stopped` event and exit. The write is best effort: when the supervisor is
 * gone its read end is gone too, so the line may be unwritable — the exit must not depend on it.
 *
 * @param {string} reason
 * @returns {void}
 */
function stopped(reason) {
  if (stoppedCalled) return;
  stoppedCalled = true;
  const code = runtimeFailed || reason === "server error" ? 1 : 0;
  armForceExit(code);
  const line = `${JSON.stringify({ event: "stopped", reason })}\n`;
  if (stdoutDead || process.stdout.destroyed) {
    exitNow(code);
    return;
  }
  try {
    process.stdout.write(line, () => exitNow(code));
  } catch {
    exitNow(code);
  }
}

/**
 * Run the real shutdown, then exit. The existing `close(reason)` promise is raced against
 * the force-exit fallback, so a hung shutdown can never keep the process (and its port) alive.
 *
 * @param {string} reason
 * @returns {void}
 */
function stop(reason) {
  if (!gate || stopping) return;
  stopping = true;
  /** @type {Promise<void>} */
  let closing;
  try {
    closing = gate.close(reason);
  } catch (error) {
    // close() must not throw, but if it ever does the stop path still ends in an exit.
    logger.debug("gate.close threw synchronously", { error: serializeError(error) });
    stopped(reason);
    return;
  }
  const fallback = new Promise((resolve) => {
    setTimeout(resolve, FORCE_EXIT_MS).unref();
  });
  void Promise.race([closing, fallback]).then(
    () => stopped(reason),
    () => stopped(reason),
  );
}

/**
 * @param {string} line
 * @returns {Promise<void>}
 */
async function boot(line) {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    fail(error, 2);
    return;
  }
  /** @type {import("./boot.mjs").GateBoot} */
  let message;
  try {
    message = validateBootMessage(parsed);
  } catch (error) {
    fail(error, 2);
    return;
  }
  try {
    gate = await startGate(message, {
      engine: lazyEngine(message.config.engine),
      logger,
      onStopped: stopped,
    });
  } catch (error) {
    fail(error, error instanceof BootError || error instanceof ConfigError ? 2 : 1);
    return;
  }
  writeStdoutLine(`${JSON.stringify({ event: "ready", port: gate.port })}\n`);
  if (endSeen) stop("supervisor gone");
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  if (booted) return;
  buffered += chunk;
  if (buffered.length > MAX_BOOT_BYTES) {
    fail(new BootError("boot message exceeds the size limit"), 2);
    return;
  }
  const newline = buffered.indexOf("\n");
  if (newline === -1) return;
  booted = true;
  const line = buffered.slice(0, newline);
  buffered = "";
  void boot(line);
});
process.stdin.on("end", () => {
  endSeen = true;
  if (!booted) {
    fail(new BootError("stdin closed before the boot message"), 2);
    return;
  }
  stop("supervisor gone");
});
process.stdin.on("error", () => {
  if (booted) stop("supervisor gone");
  else fail(new BootError("stdin failed before the boot message"), 2);
});
process.stdin.resume();

process.on("SIGTERM", () => stop("sigterm"));
process.on("SIGINT", () => stop("sigint"));
process.on("SIGHUP", () => stop("sighup"));

/**
 * Runtime failures must always end in an exit, never in a re-entrant stop() loop: when a
 * shutdown is already running its force-exit fallback ends the process; with no gate there
 * is nothing to shut down, so exit directly. The log call is safe even on a dead stderr.
 *
 * @param {unknown} error
 * @returns {void}
 */
function onRuntimeFailure(error) {
  runtimeFailed = true;
  logger.error("gate runtime failure", { error: serializeError(error) });
  if (stopping || !gate) {
    if (!gate) exitNow(1);
    return;
  }
  stop("runtime failure");
}

process.on("uncaughtException", onRuntimeFailure);
process.on("unhandledRejection", onRuntimeFailure);
