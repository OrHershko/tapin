#!/usr/bin/env node

/**
 * tapin command-line entry point: the command dispatch table and usage text only.
 * PLAN §3: this is the only place that prints unconditionally and calls process.exit;
 * each command module exports run(argv, options) and returns an exit code.
 */

const VERSION = "0.1.0-dev";

const USAGE = `usage: tapin <command> [options]

commands:
  status [--home dir] [--config file]                          print the running stack's status JSON
  close  [--home dir] [--config file]                          close the running stack
  wait --event unlocked|done [--timeout s] [--home dir] [--config file]
  mcp    [--home dir] [--config file]                          run the MCP server on stdio

options:
  --home dir      tapin home directory (default: $TAPIN_HOME or the platform state dir)
  --config file   config file path (used when src/config.mjs provides loadConfig)

exit codes: 0 ok, 1 failure, 2 usage, 3 timeout, 4 no running stack`;

/** @type {Record<string, string>} command name -> module path relative to this file */
const COMMANDS = {
  status: "./status.mjs",
  close: "./close.mjs",
  wait: "./wait.mjs",
  mcp: "./mcp.mjs",
};

/**
 * @returns {Promise<number>} process exit code
 */
async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--version") || args.includes("-v")) {
    process.stdout.write(`tapin ${VERSION}\n`);
    return 0;
  }
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const [command, ...rest] = args;
  const modulePath = command === undefined ? undefined : COMMANDS[command];
  if (modulePath === undefined) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const mod = await import(modulePath);
  return mod.run(rest, { env: process.env });
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`tapin: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
