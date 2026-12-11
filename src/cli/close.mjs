/**
 * `tapin close` — ask the running stack to shut down (works while locked, like the agent
 * route POST /<token>/close). Exit codes: 0 ok, 1 failure, 2 usage, 4 no running stack.
 */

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
    io.stderr(`tapin close: ${flags.error ?? `unexpected argument: ${flags.rest[0]}`}\n`);
    io.stderr("usage: tapin close [--home dir] [--config file]\n");
    return EXIT.USAGE;
  }
  const found = await requireStack(flags, { env, io, logger, staleOk: true });
  if (!found) return EXIT.NO_STACK;
  if (found.stale || found.context === null) {
    io.stdout("nothing to close (removed a stale stack record)\n");
    return EXIT.OK;
  }
  const context = contextForHome(found.home, options, logger);
  try {
    const client = await context.getClient();
    await client.close();
    io.stdout("closed\n");
    return EXIT.OK;
  } catch (err) {
    io.stderr(`${formatError(err)}\n`);
    return exitCodeForError(err);
  }
}
