/**
 * UI child entry point (PLAN §5.7).
 *
 * Purpose: read exactly one JSON boot line from stdin, start `startUi`, print one
 * `{"event":"ready","port":n}` line on stdout, and stop on stdin EOF (the supervisor died) or a
 * signal. stdout carries JSON events only; all diagnostics go through the logger on stderr.
 *
 * Exit codes: 0 clean, 2 invalid boot message, 1 runtime failure (including a lockout burn,
 * which must make the supervisor stop the whole stack).
 */

import { createLogger } from "../logger.mjs";
import { validateBoot } from "./boot.mjs";
import { startUi } from "./index.mjs";

const MAX_BOOT_BYTES = 256 * 1024;
const logger = createLogger({ bindings: { component: "ui-main" } });

/**
 * @param {NodeJS.ReadableStream} stream
 * @returns {Promise<string>}
 */
function readBootLine(stream) {
  return new Promise((resolve, reject) => {
    /** @type {string} */
    let text = "";
    let done = false;
    /** @type {() => void} */
    const cleanup = () => {
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
    };
    /** @param {string | Buffer} chunk */
    const onData = (chunk) => {
      if (done) return;
      text += String(chunk);
      if (Buffer.byteLength(text, "utf8") > MAX_BOOT_BYTES) {
        done = true;
        cleanup();
        reject(new Error("boot message too large"));
        return;
      }
      const newline = text.indexOf("\n");
      if (newline !== -1) {
        done = true;
        cleanup();
        resolve(text.slice(0, newline));
      }
    };
    const onEnd = () => {
      if (done) return;
      done = true;
      cleanup();
      reject(new Error("stdin closed before a boot message"));
    };
    /** @param {unknown} err */
    const onError = (err) => {
      if (done) return;
      done = true;
      cleanup();
      reject(err instanceof Error ? err : new Error("stdin error"));
    };
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
    stream.resume();
  });
}

/**
 * @param {unknown} err
 * @returns {string}
 */
function errorCode(err) {
  if (err && typeof err === "object" && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return "UNKNOWN";
}

let stopping = false;
let stopReason = "";
/** @type {import("./index.mjs").UiHandle | null} */
let handle = null;

// The supervisor's death (SIGKILL) closes the read end of our stdout pipe; the next write fails
// with EPIPE. Mark the stream dead instead of throwing, so the exit path cannot re-enter itself
// and the documented clean exit code survives. (Same rule as src/gate/main.mjs.)
let stdoutDead = false;
process.stdout.on("error", () => {
  stdoutDead = true;
});

/**
 * Best-effort JSON event on stdout: a dead pipe is not an error.
 *
 * @param {Record<string, unknown>} event
 * @returns {void}
 */
function emit(event) {
  if (stdoutDead) return;
  try {
    process.stdout.write(`${JSON.stringify(event)}\n`);
  } catch {
    stdoutDead = true;
  }
}

/**
 * @param {string} reason
 * @returns {Promise<void>}
 */
async function shutdown(reason) {
  if (stopping) return;
  stopping = true;
  stopReason = reason;
  try {
    if (handle) await handle.close(reason);
  } finally {
    process.stdin.destroy();
  }
}

process.stdin.on("error", () => {
  void shutdown("stdin-error");
});
process.on("SIGINT", () => {
  void shutdown("signal");
});
process.on("SIGTERM", () => {
  void shutdown("signal");
});

/** @type {import("./boot.mjs").UiBoot | null} */
let boot = null;
try {
  process.stdin.setEncoding("utf8");
  const line = await readBootLine(process.stdin);
  boot = validateBoot(JSON.parse(line));
} catch (err) {
  logger.error("invalid boot message", { code: errorCode(err) });
  process.exitCode = 2;
  process.stdin.destroy();
}

// Watch the supervisor pipe from the moment the boot line is parsed: EOF can arrive while the
// server is still starting, and that must not leave an orphaned listener behind.
process.stdin.on("end", () => {
  void shutdown("supervisor-gone");
});
process.stdin.on("close", () => {
  void shutdown("supervisor-gone");
});
process.stdin.resume();

if (boot !== null) {
  try {
    handle = await startUi(boot, {
      // The supervisor's pair-window watch reads this line (PLAN §5.7 addition, I7).
      onPaired(count) {
        emit({ event: "paired", count });
      },
      onClose(reason) {
        emit({ event: "stopped", reason });
        process.exitCode = reason === "lockout" ? 1 : 0;
        process.stdin.destroy();
      },
    });
  } catch (err) {
    logger.error("ui failed to start", { code: errorCode(err) });
    process.exitCode = 1;
    process.stdin.destroy();
  }
}

if (handle !== null) {
  if (stopping) {
    // EOF/signal arrived during startup: close what just came up, then exit cleanly.
    await handle.close(stopReason || "supervisor-gone");
  } else {
    emit({ event: "ready", port: handle.port });
    process.stdin.resume();
  }
}
