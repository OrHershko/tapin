/**
 * `tapin wait --event unlocked|done [--timeout s]` — block until the owner unlocks the vault
 * or presses Done (polls the status route every second). Exit codes: 0 ok, 2 usage,
 * 3 timeout, 4 no running stack, 1 other failure.
 */

import { DEFAULT_TIMEOUT_SEC, waitForEvent } from "../mcp/tools.mjs";
import {
  cliOptions,
  contextForHome,
  exitCodeForError,
  formatError,
  parseFlags,
  requireStack,
  EXIT,
} from "./common.mjs";

const USAGE_TEXT =
  "usage: tapin wait --event unlocked|done [--timeout s] [--home dir] [--config file]\n";

/**
 * @param {string[]} argv
 * @param {import("./common.mjs").CliOptions} [options]
 * @returns {Promise<number>} exit code
 */
export async function run(argv, options = {}) {
  const { env, io, logger } = cliOptions(options);
  const flags = parseFlags(argv);
  if (flags.error || flags.rest.length > 0) {
    io.stderr(`tapin wait: ${flags.error ?? `unexpected argument: ${flags.rest[0]}`}\n`);
    io.stderr(USAGE_TEXT);
    return EXIT.USAGE;
  }
  if (flags.event !== "unlocked" && flags.event !== "done") {
    io.stderr("tapin wait: --event must be unlocked or done\n");
    io.stderr(USAGE_TEXT);
    return EXIT.USAGE;
  }
  const event = flags.event;
  const timeoutSec = flags.timeout ?? DEFAULT_TIMEOUT_SEC;
  const found = await requireStack(flags, {
    env,
    io,
    logger,
    probeDeps: options.probeDeps,
  });
  if (!found) return EXIT.NO_STACK;
  const context = contextForHome(found.home, options, logger);
  try {
    const client = await context.getClient();
    const res = await waitForEvent({
      client,
      event,
      timeoutSec,
      now: context.now,
      sleep: context.sleep,
    });
    if (res.ok) {
      io.stdout(`${JSON.stringify({ event: res.event, elapsedMs: res.elapsedMs })}\n`);
      return EXIT.OK;
    }
    io.stderr(
      `TIMEOUT: event "${res.event}" not observed within ${timeoutSec}s (state: ${res.lastState}, doneCount: ${res.lastDoneCount})\n`,
    );
    return EXIT.TIMEOUT;
  } catch (err) {
    io.stderr(`${formatError(err)}\n`);
    return exitCodeForError(err);
  }
}
