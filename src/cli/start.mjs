/**
 * `tapin start` — validate config + sites, then run the supervisor in the foreground.
 *
 * usage: tapin start --site <id>[,<id>] [--config f] [--home d] [--engine e] [--locale l]
 *        [--remote mode] [--ui-port n] [--gate-port n] [--pair-fragment s]
 *        [--unsafe-credential-access]
 *
 * Prints `READY pair_link_file=<path>` (path only, never the link) and runs until the stack
 * stops (signal / child exit / pair-window expiry). Exit codes: 0 clean stop, 1 stack
 * failure, 2 usage / bad config / live-stack refusal.
 */

import { loadConfig, parseFlags, securityWarnings } from "../config.mjs";
import { ConfigError, UsageError } from "../errors.mjs";
import { loadSitesDir } from "../sites/registry.mjs";
import { createSupervisor } from "../run/supervisor.mjs";
import { cliOptions, formatError, EXIT } from "./common.mjs";

const USAGE_TEXT =
  "usage: tapin start --site <id>[,<id>] [--config f] [--home d] [--engine e] [--locale l] [--remote mode] [--ui-port n] [--gate-port n] [--pair-fragment s] [--unsafe-credential-access]\n";

/**
 * Parse flags + load the effective config + validate the selected sites.
 *
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} env
 * @param {import("./common.mjs").CliOptions} options
 * @returns {{ config: import("../config.mjs").Config, flags: import("../config.mjs").Flags, registry: import("../sites/registry.mjs").Registry }}
 * @throws {ConfigError | UsageError} On a bad flag/file/env or an unknown site id.
 */
function resolveStartArgs(argv, env, options) {
  const flags = parseFlags(argv);
  const config = loadConfig({ argv, env });
  if (flags.site === undefined || flags.site.length === 0) {
    throw new UsageError(`--site <id>[,<id>] is required\n${USAGE_TEXT}`);
  }
  const registry = options.registry ?? loadSitesDir(config.sitesDir);
  for (const id of flags.site) registry.get(id);
  return { config, flags, registry };
}

/**
 * Wire the supervisor deps from the CLI options (undefined fields fall back to defaults).
 *
 * @param {import("./common.mjs").CliOptions} options
 * @param {import("../logger.mjs").Logger} logger
 * @param {import("./common.mjs").Io} io
 * @returns {import("../run/supervisor.mjs").SupervisorDeps}
 */
function supervisorDeps(options, logger, io) {
  return {
    logger,
    print: (line) => io.stdout(`${line}\n`),
    spawn: options.spawn,
    exec: options.exec,
    fetch: options.fetch,
    now: options.now,
    sleep: options.sleep,
    rng: options.rng,
    gateMain: options.gateMain,
    uiMain: options.uiMain,
    tailscaleBin: options.tailscaleBin,
    readyTimeoutMs: options.readyTimeoutMs,
    closeTimeoutMs: options.closeTimeoutMs,
    shutdownWaitMs: options.shutdownWaitMs,
    pairPollMs: options.pairPollMs,
    pairWindowMs: options.pairWindowMs,
    signals: options.signals,
    onSignal: options.onSignal,
    offSignal: options.offSignal,
    registry: options.registry,
    probeDeps: options.probeDeps,
  };
}

/**
 * @param {string[]} argv
 * @param {import("./common.mjs").CliOptions} [options]
 * @returns {Promise<number>} exit code
 */
export async function run(argv, options = {}) {
  const { env, io, logger } = cliOptions(options);
  /** @type {{ config: import("../config.mjs").Config, flags: import("../config.mjs").Flags, registry: import("../sites/registry.mjs").Registry }} */
  let args;
  try {
    args = resolveStartArgs(argv, env, options);
  } catch (err) {
    io.stderr(`${formatError(err)}\n`);
    return EXIT.USAGE;
  }
  for (const warning of securityWarnings(args.config)) logger.warn(warning);
  const supervisor = createSupervisor({
    config: args.config,
    siteIds: args.flags.site ?? [],
    deps: supervisorDeps(options, logger, io),
  });
  try {
    const result = await supervisor.run();
    if (result.code !== 0) io.stderr(`tapin: stack stopped: ${result.reason}\n`);
    return result.code;
  } catch (err) {
    io.stderr(`${formatError(err)}\n`);
    return err instanceof UsageError || err instanceof ConfigError ? EXIT.USAGE : EXIT.FAILURE;
  }
}
