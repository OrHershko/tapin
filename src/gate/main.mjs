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
 * - exit codes: 0 clean, 2 invalid boot message, 1 runtime failure.
 */

/* eslint-disable n/no-process-exit -- this process entry point owns the documented exit codes */

import { ConfigError, serializeError } from "../errors.mjs";
import { createLogger } from "../logger.mjs";
import { BootError, validateBootMessage } from "./boot.mjs";
import { createEngine } from "./engine/index.mjs";
import { startGate } from "./index.mjs";

const MAX_BOOT_BYTES = 256 * 1024;
const logger = createLogger();

/** @type {import("./index.mjs").GateHandle | null} */
let gate = null;
let booted = false;
let stopping = false;
let endSeen = false;
let runtimeFailed = false;
let buffered = "";

/**
 * @param {unknown} error
 * @param {number} code
 * @returns {void}
 */
function fail(error, code) {
  logger.error("gate boot failed", { error: serializeError(error) });
  process.exit(code);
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
 * @param {string} reason
 * @returns {void}
 */
function stopped(reason) {
  const failed = runtimeFailed || reason === "server error";
  process.stdout.write(`${JSON.stringify({ event: "stopped", reason })}\n`, () => {
    process.exit(failed ? 1 : 0);
  });
}

/**
 * @param {string} reason
 * @returns {void}
 */
function stop(reason) {
  if (!gate || stopping) return;
  stopping = true;
  void gate.close(reason);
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
  process.stdout.write(`${JSON.stringify({ event: "ready", port: gate.port })}\n`);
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
process.on("uncaughtException", (error) => {
  runtimeFailed = true;
  logger.error("gate runtime failure", { error: serializeError(error) });
  if (gate) stop("runtime failure");
  else process.exit(1);
});
process.on("unhandledRejection", (error) => {
  runtimeFailed = true;
  logger.error("gate runtime failure", { error: serializeError(error) });
  if (gate) stop("runtime failure");
  else process.exit(1);
});
