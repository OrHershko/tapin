/**
 * Shared plumbing for the tapin CLI commands (status / close / wait / mcp).
 *
 * PLAN §3: only `src/cli/*` may print or call process.exit, so every command module exports
 * `run(argv, options)` and RETURNS an exit code; index.mjs performs the single process.exit.
 */

import { loadConfig } from "../config.mjs";
import { LockedError, TapinError } from "../errors.mjs";
import { createLogger } from "../logger.mjs";
import { createStackContext } from "../mcp/server.mjs";
import { readStackFile, stackFilePath } from "../run/stack-file.mjs";

/** Exit codes (brief W2e): 0 ok, 1 failure, 2 usage, 3 timeout, 4 no running stack. */
export const EXIT = Object.freeze({ OK: 0, FAILURE: 1, USAGE: 2, TIMEOUT: 3, NO_STACK: 4 });

/**
 * @typedef {object} Io
 * @property {(text: string) => void} stdout
 * @property {(text: string) => void} stderr
 */

/**
 * @typedef {object} ParsedFlags
 * @property {string | undefined} home
 * @property {string | undefined} config
 * @property {string | undefined} event
 * @property {number | undefined} timeout
 * @property {string[]} rest
 * @property {string | null} error
 */

/**
 * @typedef {object} CliOptions
 * @property {NodeJS.ProcessEnv} [env]
 * @property {Io} [io]
 * @property {import("../logger.mjs").Logger} [logger]
 * @property {typeof fetch} [fetch]
 * @property {number} [timeoutMs]
 * @property {() => number} [now]
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {typeof import("node:child_process").spawn} [spawn] supervisor child spawn (tests)
 * @property {import("../run/tailscale.mjs").ExecFn} [exec] tailscale exec (tests)
 * @property {import("../run/tokens.mjs").Rng} [rng] secret randomness (tests)
 * @property {string} [gateMain] gate entry script (tests)
 * @property {string} [uiMain] ui entry script (tests)
 * @property {string} [tailscaleBin] tailscale binary (tests)
 * @property {number} [readyTimeoutMs]
 * @property {number} [closeTimeoutMs]
 * @property {number} [shutdownWaitMs]
 * @property {number} [closeConfirmMs] `tapin close` confirmation window (default 10 s).
 * @property {number} [sigkillAfterMs] `tapin close` SIGTERM -> SIGKILL escalation (default 3 s).
 * @property {(pid: number, signal: NodeJS.Signals) => void} [kill] Signal sender (tests).
 * @property {number} [pairPollMs]
 * @property {number} [pairWindowMs]
 * @property {string[]} [signals]
 * @property {(sig: string, fn: () => void) => void} [onSignal]
 * @property {(sig: string, fn: () => void) => void} [offSignal]
 * @property {import("../sites/registry.mjs").Registry} [registry]
 * @property {import("../run/stack-probe.mjs").ProbeDeps} [probeDeps] stack-liveness probe (tests)
 */

/**
 * @param {Partial<Io>} [io]
 * @returns {Io}
 */
export function makeIo(io = {}) {
  return {
    stdout: io.stdout ?? ((text) => process.stdout.write(text)),
    stderr: io.stderr ?? ((text) => process.stderr.write(text)),
  };
}

/**
 * Normalise the per-command options (env, io, logger with a stderr sink).
 *
 * @param {CliOptions} [options]
 * @returns {{ env: NodeJS.ProcessEnv, io: Io, logger: import("../logger.mjs").Logger }}
 */
export function cliOptions(options = {}) {
  const env = options.env ?? process.env;
  const io = options.io ?? makeIo();
  const rawLevel = env.TAPIN_LOG_LEVEL ?? "warn";
  const level = ["error", "warn", "info", "debug"].includes(rawLevel) ? rawLevel : "warn";
  const logger =
    options.logger ??
    createLogger({
      level: /** @type {import("../logger.mjs").LogLevel} */ (level),
      sink: (line) => io.stderr(`${line}\n`),
    });
  return { env, io, logger };
}

/** String-valued flags and the ParsedFlags field they fill. */
/** @type {Record<string, "home" | "config" | "event">} */
const STRING_FLAGS = { "--home": "home", "--config": "config", "--event": "event" };

/**
 * @param {ParsedFlags} parsed
 * @param {"home" | "config" | "event"} field
 * @param {string} name
 * @param {string | undefined} value
 * @returns {boolean} False when the flag is invalid (error set).
 */
function assignStringFlag(parsed, field, name, value) {
  if (value === undefined) {
    parsed.error = `${name} requires a value`;
    return false;
  }
  parsed[field] = value;
  return true;
}

/**
 * @param {ParsedFlags} parsed
 * @param {string | undefined} value
 * @returns {boolean}
 */
function assignTimeoutFlag(parsed, value) {
  const n = Number(value);
  if (value === undefined || !Number.isInteger(n) || n < 1 || n > 86400) {
    parsed.error = "--timeout must be an integer in 1..86400";
    return false;
  }
  parsed.timeout = n;
  return true;
}

/**
 * Parse `--home/--config/--event/--timeout` (both `--flag value` and `--flag=value` forms).
 * Unknown options and positional arguments are collected in `error`/`rest`.
 *
 * @param {string[]} argv
 * @returns {ParsedFlags}
 */
export function parseFlags(argv) {
  /** @type {ParsedFlags} */
  const parsed = {
    home: undefined,
    config: undefined,
    event: undefined,
    timeout: undefined,
    rest: [],
    error: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      parsed.rest.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const value = eq === -1 ? argv[i + 1] : arg.slice(eq + 1);
    if (eq === -1 && value !== undefined) i += 1;
    const field = STRING_FLAGS[name];
    if (field !== undefined) {
      if (!assignStringFlag(parsed, field, name, value)) return parsed;
      continue;
    }
    if (name === "--timeout") {
      if (!assignTimeoutFlag(parsed, value)) return parsed;
      continue;
    }
    parsed.error = `unknown option: ${name}`;
    return parsed;
  }
  return parsed;
}

/**
 * @param {unknown} err
 * @returns {number} The process exit code for a failed command.
 */
export function exitCodeForError(err) {
  if (err instanceof TapinError && err.code === "NO_STACK") return EXIT.NO_STACK;
  return EXIT.FAILURE;
}

/**
 * @param {unknown} err
 * @returns {string} One-line, secret-free error text (logger redaction applies to messages).
 */
export function formatError(err) {
  if (err instanceof LockedError) return `tapin: ${err.message}`;
  if (err instanceof TapinError) return `tapin: ERROR[${err.code}]: ${err.message}`;
  return `tapin: ${err instanceof Error ? err.message : String(err)}`;
}

/**
 * Rebuild the CLI argv that loadConfig understands from the parsed per-command flags.
 *
 * @param {ParsedFlags} flags
 * @returns {string[]}
 */
export function cliArgv(flags) {
  /** @type {string[]} */
  const argv = [];
  if (flags.config !== undefined) argv.push("--config", flags.config);
  if (flags.home !== undefined) argv.push("--home", flags.home);
  return argv;
}

/**
 * Load the REAL effective config for a command: flags > env > file > defaults
 * (PLAN §5.1). A bad file, env var or flag throws ConfigError, which index.mjs maps to
 * exit code 2 with the message and path.
 *
 * @param {ParsedFlags} flags
 * @param {NodeJS.ProcessEnv} env
 * @param {import("../logger.mjs").Logger} [_logger]
 * @returns {Promise<import("../config.mjs").Config>}
 */
export async function loadCliConfig(flags, env, _logger) {
  return loadConfig({ argv: cliArgv(flags), env });
}

/**
 * Resolve the home directory from the parsed flags through the real loadConfig, so
 * `--home`, `TAPIN_HOME`, `<home>/config.json` and `--config <file>` are all honoured.
 *
 * @param {ParsedFlags} flags
 * @param {NodeJS.ProcessEnv} env
 * @param {import("../logger.mjs").Logger} logger
 * @returns {Promise<string>}
 */
export async function homeFromFlags(flags, env, logger) {
  return (await loadCliConfig(flags, env, logger)).home;
}

/**
 * Resolve home + the running stack; reports and returns null when no stack runs.
 *
 * @param {ParsedFlags} flags
 * @param {object} options
 * @param {NodeJS.ProcessEnv} options.env
 * @param {Io} options.io
 * @param {import("../logger.mjs").Logger} options.logger
 * @param {boolean} [options.staleOk] Report a removed stale record instead of "no running stack".
 * @param {import("../run/stack-probe.mjs").ProbeDeps} [options.probeDeps] Probe injection (tests).
 * @returns {Promise<{ home: string, context: import("../mcp/server.mjs").ToolContext | null, stack: import("../run/stack-file.mjs").LiveStackFile | null, stale?: boolean } | null>}
 */
export async function requireStack(flags, { env, io, logger, staleOk = false, probeDeps }) {
  const home = await homeFromFlags(flags, env, logger);
  let stale = false;
  const stack = await readStackFile(home, logger, {
    ...probeDeps,
    onStale: () => {
      stale = true;
    },
  });
  if (!stack) {
    if (staleOk && stale) return { home, context: null, stack: null, stale: true };
    io.stderr(
      `tapin: no running stack (looked for ${stackFilePath(home)}); start one with: tapin start --site <id>\n`,
    );
    return null;
  }
  return { home, context: createStackContext({ home, logger }), stack, stale: false };
}

/**
 * Build the tool context for a command that already resolved the home.
 *
 * @param {string} home
 * @param {CliOptions} options
 * @param {import("../logger.mjs").Logger} logger
 * @returns {import("../mcp/server.mjs").ToolContext}
 */
export function contextForHome(home, options, logger) {
  return createStackContext({
    home,
    logger,
    fetch: options.fetch,
    timeoutMs: options.timeoutMs,
    now: options.now,
    sleep: options.sleep,
    probeDeps: options.probeDeps,
  });
}
