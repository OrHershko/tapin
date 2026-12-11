/**
 * `tapin close` — ask the running stack to shut down (works while locked, like the agent
 * route POST /<token>/close). When the gate cannot be reached but the supervisor process is
 * identity-verified and alive, fall back to SIGTERM (then SIGKILL after a bound) and confirm
 * that the record is gone before reporting success (F1).
 *
 * Exit codes: 0 only when the stack is actually gone, 1 failure, 2 usage, 4 no running stack.
 */

import { stat } from "node:fs/promises";

import { TapinError } from "../errors.mjs";
import { isPidAlive, readStackFile, stackFilePath } from "../run/stack-file.mjs";
import { isTapinProcess } from "../run/stack-probe.mjs";
import {
  cliOptions,
  contextForHome,
  formatError,
  parseFlags,
  requireStack,
  EXIT,
} from "./common.mjs";

/** How long a SIGTERM'd supervisor gets before SIGKILL (F1). */
const SIGKILL_AFTER_MS = 3000;
/** How long `close` waits for the stack record to disappear before it reports failure. */
const CLOSE_CONFIRM_MS = 10_000;
/** Poll interval while waiting for a process/record to disappear. */
const POLL_MS = 50;

/** @param {unknown} err @returns {string} */
function errText(err) {
  return err instanceof Error ? err.message : String(err);
}

/** @param {string} file @returns {Promise<boolean>} */
async function fileExists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Wait until `<home>/run/stack.json` is gone. A dead pid is deterministic evidence: the
 * record is cleaned through `readStackFile` so "gone" also means "run files removed".
 *
 * @param {object} o
 * @param {string} o.home
 * @param {number} o.pid
 * @param {number} o.deadline
 * @param {() => number} o.now
 * @param {(ms: number) => Promise<void>} o.sleep
 * @param {import("../logger.mjs").Logger} o.logger
 * @param {import("../run/stack-probe.mjs").ProbeDeps} [o.probeDeps]
 * @returns {Promise<boolean>}
 */
async function waitForStackGone({ home, pid, deadline, now, sleep, logger, probeDeps }) {
  for (;;) {
    if (!(await fileExists(stackFilePath(home)))) return true;
    if (!isPidAlive(pid)) {
      await readStackFile(home, logger, probeDeps);
      return !(await fileExists(stackFilePath(home)));
    }
    if (now() >= deadline) return false;
    await sleep(POLL_MS);
  }
}

/**
 * @param {number} pid
 * @param {NodeJS.Signals} signal
 * @param {(pid: number, signal: NodeJS.Signals) => void} kill
 * @param {import("./common.mjs").Io} io
 * @returns {boolean} True when the signal was sent.
 */
function sendSignal(pid, signal, kill, io) {
  try {
    kill(pid, signal);
    io.stdout(`sent ${signal} to pid ${pid}\n`);
    return true;
  } catch (err) {
    io.stderr(
      `tapin: could not ${signal === "SIGKILL" ? "kill" : "stop"} pid ${pid}: ${errText(err)}\n`,
    );
    return false;
  }
}

/**
 * Wait for SIGTERM to take effect, then SIGKILL what is still alive.
 *
 * @param {number} pid
 * @param {import("./common.mjs").CliOptions} cli
 * @param {() => number} now
 * @param {(ms: number) => Promise<void>} sleep
 * @param {(pid: number, signal: NodeJS.Signals) => void} kill
 * @param {import("./common.mjs").Io} io
 * @returns {Promise<boolean>} False when the SIGKILL itself could not be sent.
 */
async function escalateToSigkill(pid, cli, now, sleep, kill, io) {
  const killDeadline = now() + (cli.sigkillAfterMs ?? SIGKILL_AFTER_MS);
  while (isPidAlive(pid) && now() < killDeadline) await sleep(POLL_MS);
  if (!isPidAlive(pid)) return true;
  return sendSignal(pid, "SIGKILL", kill, io);
}

/**
 * The supervisor died between the failed HTTP close and the fallback: clean the record and
 * report success only if it is actually gone.
 *
 * @param {{ home: string, stack: import("../run/stack-file.mjs").StackFile, io: import("./common.mjs").Io, logger: import("../logger.mjs").Logger, cli: import("./common.mjs").CliOptions }} o
 * @returns {Promise<number>}
 */
async function finishDeadSupervisor({ home, stack, io, logger, cli }) {
  const now = cli.now ?? Date.now;
  const sleep = cli.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const gone = await waitForStackGone({
    home,
    pid: stack.pid,
    deadline: now() + (cli.closeConfirmMs ?? CLOSE_CONFIRM_MS),
    now,
    sleep,
    logger,
    probeDeps: cli.probeDeps,
  });
  if (gone) {
    io.stdout("closed\n");
    return EXIT.OK;
  }
  io.stderr(`tapin: the stack record at ${stackFilePath(home)} could not be removed\n`);
  return EXIT.FAILURE;
}

/**
 * Stop an identity-verified supervisor without the gate: SIGTERM, SIGKILL after the bound,
 * then confirm the record is gone. Never reports success it did not achieve.
 *
 * @param {object} o
 * @param {string} o.home
 * @param {import("../run/stack-file.mjs").StackFile} o.stack
 * @param {import("./common.mjs").Io} o.io
 * @param {import("../logger.mjs").Logger} o.logger
 * @param {import("./common.mjs").CliOptions} o.cli
 * @returns {Promise<number>}
 */
async function terminateSupervisor({ home, stack, io, logger, cli }) {
  const now = cli.now ?? Date.now;
  const sleep = cli.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const kill = cli.kill ?? process.kill;
  const identity = cli.probeDeps?.isTapinProcess ?? isTapinProcess;

  if (!isPidAlive(stack.pid)) {
    return finishDeadSupervisor({ home, stack, io, logger, cli });
  }
  if (!identity(stack.pid, stack.pidStart)) {
    io.stderr(
      `tapin: pid ${stack.pid} is not the recorded tapin supervisor; refusing to signal it\n`,
    );
    return EXIT.FAILURE;
  }
  if (!sendSignal(stack.pid, "SIGTERM", kill, io)) return EXIT.FAILURE;
  if (!(await escalateToSigkill(stack.pid, cli, now, sleep, kill, io))) return EXIT.FAILURE;
  const gone = await waitForStackGone({
    home,
    pid: stack.pid,
    deadline: now() + (cli.closeConfirmMs ?? CLOSE_CONFIRM_MS),
    now,
    sleep,
    logger,
    probeDeps: cli.probeDeps,
  });
  if (!gone) {
    io.stderr(
      `tapin: the stack is still running (pid ${stack.pid}, ${stackFilePath(home)}); it did not stop\n`,
    );
    return EXIT.FAILURE;
  }
  io.stdout("closed\n");
  return EXIT.OK;
}

/**
 * Try the HTTP close route first; a null result means "fall back to the supervisor pid".
 *
 * @param {{ home: string, stack: import("../run/stack-file.mjs").StackFile }} found
 * @param {import("./common.mjs").CliOptions} options
 * @param {import("./common.mjs").Io} io
 * @param {import("../logger.mjs").Logger} logger
 * @returns {Promise<number | null>}
 */
async function closeViaGate(found, options, io, logger) {
  const { home, stack } = found;
  const context = contextForHome(home, options, logger);
  try {
    const client = await context.getClient();
    await client.close();
  } catch (err) {
    if (err instanceof TapinError && err.code === "NO_STACK") {
      if (!(await fileExists(stackFilePath(home)))) {
        io.stdout("closed\n");
        return EXIT.OK;
      }
    }
    io.stderr(`tapin: the gate did not accept the close request: ${formatError(err)}\n`);
    return null;
  }
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const gone = await waitForStackGone({
    home,
    pid: stack.pid,
    deadline: now() + (options.closeConfirmMs ?? CLOSE_CONFIRM_MS),
    now,
    sleep,
    logger,
    probeDeps: options.probeDeps,
  });
  if (gone) {
    io.stdout("closed\n");
    return EXIT.OK;
  }
  if (!isPidAlive(stack.pid)) {
    io.stderr(`tapin: the supervisor pid ${stack.pid} is gone but the stack record remains\n`);
    return EXIT.FAILURE;
  }
  io.stderr(
    `tapin: the gate accepted close but the stack did not stop within ${
      options.closeConfirmMs ?? CLOSE_CONFIRM_MS
    } ms; stopping the supervisor\n`,
  );
  return null;
}

/**
 * @param {string[]} argv
 * @param {import("./common.mjs").CliOptions} [options]
 * @returns {Promise<number>} exit code
 */
export async function run(argv, options = {}) {
  const { env, io, logger } = cliOptions(options);
  const flags = parseFlags(argv);
  if (flags.error || flags.rest.length > 0) {
    io.stderr(`tapin close: ${flags.error ?? `unexpected argument: ${flags.rest[0]}`}\n`);
    io.stderr("usage: tapin close [--home dir] [--config file]\n");
    return EXIT.USAGE;
  }
  const found = await requireStack(flags, {
    env,
    io,
    logger,
    staleOk: true,
    probeDeps: options.probeDeps,
  });
  if (!found) return EXIT.NO_STACK;
  if (found.stale || found.context === null || found.stack === null) {
    io.stdout("nothing to close (removed a stale stack record)\n");
    return EXIT.OK;
  }
  const stack = found.stack;
  if (stack.verified === false) {
    io.stderr(
      "tapin: warning: the stack is running but did not answer the status probe; trying the close route\n",
    );
  }
  const viaGate = await closeViaGate({ home: found.home, stack }, options, io, logger);
  if (viaGate !== null) return viaGate;
  io.stderr(`tapin: falling back to the supervisor pid ${stack.pid}\n`);
  return terminateSupervisor({ home: found.home, stack, io, logger, cli: options });
}
