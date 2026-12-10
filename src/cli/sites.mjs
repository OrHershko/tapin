/**
 * `tapin sites` — list the site registry (ids, labels, login hosts) from the effective
 * config's sitesDir (flags > env > file > package default). Exit codes: 0 ok, 2 config/usage.
 */

import { loadConfig } from "../config.mjs";
import { loadSitesDir } from "../sites/registry.mjs";
import { cliOptions, formatError, EXIT } from "./common.mjs";

/**
 * @param {string[]} argv
 * @param {import("./common.mjs").CliOptions} [options]
 * @returns {Promise<number>} exit code
 */
export async function run(argv, options = {}) {
  const { env, io } = cliOptions(options);
  /** @type {import("../config.mjs").Config} */
  let config;
  try {
    config = loadConfig({ argv, env });
  } catch (err) {
    io.stderr(`${formatError(err)}\n`);
    return EXIT.USAGE;
  }
  /** @type {import("../sites/registry.mjs").Registry} */
  let registry;
  try {
    registry = loadSitesDir(config.sitesDir);
  } catch (err) {
    io.stderr(`${formatError(err)}\n`);
    return EXIT.USAGE;
  }
  const sites = registry.list();
  if (sites.length === 0) {
    io.stdout("(no sites)\n");
    return EXIT.OK;
  }
  io.stdout("id\tlabel\tlogin_host\tlogin_url\n");
  for (const site of sites) {
    io.stdout(`${site.id}\t${site.label}\t${new URL(site.loginUrl).hostname}\t${site.loginUrl}\n`);
  }
  return EXIT.OK;
}
