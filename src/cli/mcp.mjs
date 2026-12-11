/**
 * `tapin mcp` — run the MCP server on stdio (newline-delimited JSON-RPC 2.0). The stack is
 * resolved from `<home>/run/stack.json` per tool call, so a stack started later is picked up;
 * until then tools answer NO_STACK as a normal isError result. Exits 0 when stdin closes.
 */

import { readStackFile } from "../run/stack-file.mjs";
import { startMcpServer } from "../mcp/server.mjs";
import { cliOptions, contextForHome, homeFromFlags, parseFlags, EXIT } from "./common.mjs";

/**
 * @param {string[]} argv
 * @param {import("./common.mjs").CliOptions & { input?: NodeJS.ReadableStream, output?: { write: (data: string) => void } }} [options]
 * @returns {Promise<number>} exit code
 */
export async function run(argv, options = {}) {
  const { env, io, logger } = cliOptions(options);
  const flags = parseFlags(argv);
  if (flags.error || flags.rest.length > 0) {
    io.stderr(`tapin mcp: ${flags.error ?? `unexpected argument: ${flags.rest[0]}`}\n`);
    io.stderr("usage: tapin mcp [--home dir] [--config file]\n");
    return EXIT.USAGE;
  }
  const home = await homeFromFlags(flags, env, logger);
  if (!(await readStackFile(home, logger, options.probeDeps))) {
    logger.warn("no running stack yet; tools will report NO_STACK until `tapin start` runs", {
      home,
    });
  }
  const context = contextForHome(home, options, logger);
  await startMcpServer({
    input: options.input ?? process.stdin,
    output: options.output ?? process.stdout,
    logger,
    context,
  });
  return EXIT.OK;
}
