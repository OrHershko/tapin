/**
 * `tapin config` — print the effective config (flags > env > file > defaults), secrets-free
 * by construction (config files never hold secrets; the output is additionally redacted),
 * plus the loud security warnings on stderr. `--schema` prints the key/env/flag summary.
 * Exit codes: 0 ok, 2 config/usage.
 */

import { configSchemaSummary, loadConfig, securityWarnings } from "../config.mjs";
import { redactText } from "../logger.mjs";
import { cliOptions, formatError, EXIT } from "./common.mjs";

/**
 * @param {string[]} argv
 * @param {import("./common.mjs").CliOptions} [options]
 * @returns {Promise<number>} exit code
 */
export async function run(argv, options = {}) {
  const { env, io } = cliOptions(options);
  if (argv.includes("--schema")) {
    io.stdout(`${configSchemaSummary()}\n`);
    return EXIT.OK;
  }
  /** @type {import("../config.mjs").Config} */
  let config;
  try {
    config = loadConfig({ argv, env });
  } catch (err) {
    io.stderr(`${formatError(err)}\n`);
    return EXIT.USAGE;
  }
  for (const warning of securityWarnings(config)) io.stderr(`${warning}\n`);
  io.stdout(`${redactText(JSON.stringify(config, null, 2))}\n`);
  return EXIT.OK;
}
