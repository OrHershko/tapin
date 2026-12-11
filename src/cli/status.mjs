/**
 * `tapin status` — print the running stack's status JSON with secrets absent.
 * Exit codes: 0 ok, 1 failure, 2 usage, 4 no running stack.
 */

import { toPublicStatus } from "../mcp/tools.mjs";
import {
  cliOptions,
  contextForHome,
  exitCodeForError,
  formatError,
  parseFlags,
  requireStack,
  EXIT,
} from "./common.mjs";

/**
 * @param {string[]} argv
 * @param {import("./common.mjs").CliOptions} [options]
 * @returns {Promise<number>} exit code
 */
export async function run(argv, options = {}) {
  const { env, io, logger } = cliOptions(options);
  const flags = parseFlags(argv);
  if (flags.error || flags.rest.length > 0) {
    io.stderr(`tapin status: ${flags.error ?? `unexpected argument: ${flags.rest[0]}`}\n`);
    io.stderr("usage: tapin status [--home dir] [--config file]\n");
    return EXIT.USAGE;
  }
  const found = await requireStack(flags, {
    env,
    io,
    logger,
    probeDeps: options.probeDeps,
  });
  if (!found) return EXIT.NO_STACK;
  if (found.stack?.verified === false) {
    io.stderr(
      "tapin: warning: the stack is running but did not answer the status probe; try again\n",
    );
  }
  const context = contextForHome(found.home, options, logger);
  try {
    const client = await context.getClient();
    io.stdout(`${JSON.stringify(toPublicStatus(await client.status()), null, 2)}\n`);
    return EXIT.OK;
  } catch (err) {
    io.stderr(`${formatError(err)}\n`);
    return exitCodeForError(err);
  }
}
