#!/usr/bin/env node

/**
 * tapin command-line entry point: the command dispatch table and usage text only.
 * PLAN §3: this is the only place that prints unconditionally and calls process.exit;
 * each command module exports run(argv, options) and returns an exit code.
 * Config/usage errors thrown by any command exit 2 with the ConfigError/UsageError
 * message (which names the offending file or flag).
 */

import { TapinError } from "../errors.mjs";
import { formatError } from "./common.mjs";

const VERSION = "0.1.0-dev";

const USAGE = `usage: tapin <command> [options]

commands:
  start --site <id>[,<id>] [--config f] [--home d] [--engine e] [--locale l] [--remote mode]
        [--ui-port n] [--gate-port n] [--pair-fragment s] [--unsafe-credential-access]
                                                                    start the stack, print READY pair_link_file=<path>
  status [--home dir] [--config file]                          print the running stack's status JSON
  close  [--home dir] [--config file]                          close the running stack
  wait --event unlocked|done [--timeout s] [--home dir] [--config file]
  sites  [--home dir] [--config file]                          list registry site ids/labels/login hosts
  config [--home dir] [--config file] [--schema]               print the effective config (secrets-free)
  mcp    [--home dir] [--config file]                          run the MCP server on stdio

options:
  --home dir      tapin home directory (default: $TAPIN_HOME or the platform state dir)
  --config file   config file path (flags > env TAPIN_* > file > defaults)

exit codes: 0 ok, 1 failure, 2 usage/config, 3 timeout, 4 no running stack`;

/** @type {Record<string, string>} command name -> module path relative to this file */
const COMMANDS = {
  start: "./start.mjs",
  status: "./status.mjs",
  close: "./close.mjs",
  wait: "./wait.mjs",
  sites: "./sites.mjs",
  config: "./config.mjs",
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

// Set `process.exitCode` instead of calling `process.exit()`: on Windows, exiting while an
// undici fetch handle is closing triggers a libuv assertion (uv_async_send on a closing
// handle). Finite commands have no live handles left, so Node exits by itself shortly after.
main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    const usage =
      err instanceof TapinError && (err.code === "CONFIG_ERROR" || err.code === "USAGE_ERROR");
    process.stderr.write(`${formatError(err)}\n`);
    process.exitCode = usage ? 2 : 1;
  },
);
