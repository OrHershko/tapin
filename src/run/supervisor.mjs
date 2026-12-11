/**
 * Supervisor for the tapin stack (PLAN §5.7, I7) — `tapin start` runs this in the foreground.
 *
 * Invariants: secrets never travel in argv/env (one JSON boot line on stdin, see children.mjs);
 * the pair link is never printed/logged, only `READY pair_link_file=<path>`; spawn order gate ->
 * ui -> (tailscale serve) -> probe -> link file -> stack.json + agent.token -> READY; stop-all
 * (I7) semantics live in shutdown.mjs; refuses to start on a LIVE stack, replaces stale files.
 * Pair-window watch (addition to §5.7, docs/supervisor.md): the UI child reports pairings with
 * a `{"event":"paired","count":n}` stdout line; count 0 for ui.pairWindowMin stops the stack.
 */

import { spawn as defaultSpawn } from "node:child_process";
import crypto from "node:crypto";
import { chmod, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ConfigError, TapinError, UsageError } from "../errors.mjs";
import { createLogger } from "../logger.mjs";
import { loadSitesDir } from "../sites/registry.mjs";
import {
  awaitReady,
  gateBoot,
  spawnChild,
  uiBoot,
  uiHostsFor,
  writeAgentToken,
} from "./children.mjs";
import { buildPairLink, writePairLinkFile } from "./links.mjs";
import { acquireStackLock, releaseStackLock } from "./lock.mjs";
import { readStackFile, stackFilePath, writeStackFile } from "./stack-file.mjs";
import { processStartTime } from "./stack-probe.mjs";
import { stopAll } from "./shutdown.mjs";
import { defaultExec, probeServe, startServe, tailscaleDnsName } from "./tailscale.mjs";
import { assertSecrets, mintSecrets } from "./tokens.mjs";

/** @typedef {import("./types.mjs").Config} Config */
/** @typedef {import("./types.mjs").Registry} Registry */
/** @typedef {import("./types.mjs").SupervisorDeps} SupervisorDeps */
/** @typedef {import("./types.mjs").SupervisorResult} SupervisorResult */
/** @typedef {import("./types.mjs").Ctx} Ctx */
/** @typedef {import("./types.mjs").State} State */
/** @typedef {import("./types.mjs").Secrets} Secrets */

/**
 * @param {unknown} e
 * @returns {string}
 */
function errText(e) {
  return e instanceof Error ? e.message : String(e);
}

/**
 * @returns {string[]} Signals handled by default (SIGBREAK only on win32).
 */
function defaultSignals() {
  const base = ["SIGINT", "SIGTERM", "SIGHUP"];
  return process.platform === "win32" ? [...base, "SIGBREAK"] : base;
}

/**
 * IO-ish deps (logger, clock, sleep, fetch, spawn, exec, rng, print).
 * @param {SupervisorDeps} deps
 * @returns {Pick<Ctx, "logger" | "now" | "sleep" | "fetch" | "spawn" | "exec" | "rng" | "print">}
 */
function ioDefaults(deps) {
  return {
    logger: deps.logger ?? createLogger({ level: "warn" }),
    now: deps.now ?? Date.now,
    sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    fetch: deps.fetch ?? globalThis.fetch,
    spawn: deps.spawn ?? defaultSpawn,
    exec: deps.exec ?? defaultExec,
    rng: deps.rng ?? crypto.randomBytes,
    print: deps.print ?? (() => {}),
  };
}

/**
 * Timing deps (readiness timeout, close timeout, shutdown wait, pair window).
 * @param {SupervisorDeps} deps
 * @param {Config} config
 * @returns {Pick<Ctx, "readyTimeoutMs" | "closeTimeoutMs" | "shutdownWaitMs" | "pairPollMs" | "pairWindowMs">}
 */
function timingDefaults(deps, config) {
  return {
    readyTimeoutMs: deps.readyTimeoutMs ?? 20000,
    closeTimeoutMs: deps.closeTimeoutMs ?? 2500,
    shutdownWaitMs: deps.shutdownWaitMs ?? 10000,
    pairPollMs: deps.pairPollMs ?? 250,
    pairWindowMs: deps.pairWindowMs ?? config.ui.pairWindowMin * 60000,
  };
}

/**
 * Process-path and signal deps.
 * @param {SupervisorDeps} deps
 * @returns {Pick<Ctx, "gateMain" | "uiMain" | "tailscaleBin" | "signals" | "onSignal" | "offSignal">}
 */
function procDefaults(deps) {
  return {
    gateMain: deps.gateMain ?? fileURLToPath(new URL("../gate/main.mjs", import.meta.url)),
    uiMain: deps.uiMain ?? fileURLToPath(new URL("../ui/main.mjs", import.meta.url)),
    tailscaleBin: deps.tailscaleBin ?? "tailscale",
    signals: deps.signals ?? defaultSignals(),
    onSignal: deps.onSignal ?? ((sig, fn) => process.on(sig, fn)),
    offSignal: deps.offSignal ?? ((sig, fn) => process.removeListener(sig, fn)),
  };
}

/**
 * @returns {State}
 */
function createState() {
  return {
    children: new Map(),
    stopping: false,
    stopPromise: null,
    stopReason: "",
    exitCode: 0,
    paired: false,
    gatePort: 0,
    uiPort: 0,
    serve: null,
    dns: null,
    secrets: null,
    startedAt: 0,
    pairLinkFile: null,
    lockFd: null,
    signalFns: new Map(),
  };
}

/**
 * Resolve all deps to their defaults and compute derived paths.
 *
 * @param {Config} config
 * @param {readonly string[]} siteIds
 * @param {SupervisorDeps} deps
 * @returns {Ctx}
 */
function resolveCtx(config, siteIds, deps) {
  const runDir = path.join(config.home, "run");
  return {
    config,
    siteIds,
    runDir,
    vaultDir: path.join(config.home, "vault"),
    agentTokenFile: path.join(runDir, "agent.token"),
    probeDeps: deps.probeDeps ?? {},
    registry: deps.registry,
    onStop: () => Promise.resolve(),
    state: createState(),
    ...ioDefaults(deps),
    ...timingDefaults(deps, config),
    ...procDefaults(deps),
  };
}

/**
 * Preflight: take the startup lock, refuse a live stack, prepare dirs, mint secrets and load
 * the registry. Any failure after the lock was taken releases it again.
 *
 * @param {Ctx} ctx
 * @returns {Promise<{ secrets: Secrets, registry: Registry }>}
 */
async function preflight(ctx) {
  await mkdir(ctx.runDir, { recursive: true, mode: 0o700 });
  await chmod(ctx.runDir, 0o700);
  ctx.state.lockFd = acquireStackLock(ctx.runDir, ctx.probeDeps);
  try {
    const live = await readStackFile(ctx.config.home, ctx.logger, ctx.probeDeps);
    if (live !== null) {
      if (live.verified === false) {
        throw new UsageError(
          `a live tapin stack is running but did not answer the status probe (pid ${live.pid}, ${stackFilePath(ctx.config.home)}); try again, or stop it with: tapin close`,
        );
      }
      throw new UsageError(
        `a live tapin stack already exists (pid ${live.pid}, ${stackFilePath(ctx.config.home)}); stop it first with: tapin close`,
      );
    }
    await mkdir(ctx.vaultDir, { recursive: true, mode: 0o700 });
    await chmod(ctx.vaultDir, 0o700);
    const secrets = mintSecrets(ctx.rng);
    assertSecrets(secrets);
    const registry = ctx.registry ?? loadSitesDir(ctx.config.sitesDir);
    return { secrets, registry };
  } catch (err) {
    await releaseStackLock(ctx.runDir, ctx.state.lockFd);
    ctx.state.lockFd = null;
    throw err;
  }
}

/**
 * Start the tailscale serve mapping and probe it; a probe failure throws (-> stop-all).
 *
 * @param {Ctx} ctx
 * @returns {Promise<void>}
 */
async function startTailscale(ctx) {
  if (ctx.state.dns === null) {
    ctx.state.dns = await tailscaleDnsName({ bin: ctx.tailscaleBin, exec: ctx.exec });
  }
  const dnsName = ctx.state.dns;
  ctx.state.serve = startServe({
    bin: ctx.tailscaleBin,
    spawn: ctx.spawn,
    servePort: ctx.config.remote.servePort,
    uiPort: ctx.state.uiPort,
    exec: ctx.exec,
  });
  ctx.state.serve.child.on("exit", () => {
    if (!ctx.state.stopping) void ctx.onStop("tailscale serve exited", 1);
  });
  const url = `https://${dnsName}:${ctx.config.remote.servePort}/`;
  const probe = await probeServe(url, ctx.fetch);
  if (!probe.ok) {
    throw new TapinError(`tailscale serve probe failed for ${url}: ${probe.error ?? "no answer"}`, {
      code: "STACK_BOOT_FAILED",
    });
  }
  ctx.logger.info("tailscale serve up", {
    dns: dnsName,
    servePort: ctx.config.remote.servePort,
    probeStatus: probe.status,
  });
}

/**
 * Boot gate -> ui -> (tailscale serve -> probe) -> link file -> stack.json + agent.token -> READY.
 *
 * @param {Ctx} ctx
 * @param {Secrets} secrets
 * @param {Registry} registry
 * @returns {Promise<void>}
 */
async function bootStack(ctx, secrets, registry) {
  /** @type {Record<string, string>} */
  const labels = {};
  for (const id of ctx.siteIds) labels[id] = registry.get(id).label;
  const gate = spawnChild(ctx, "gate", ctx.gateMain, gateBoot(ctx, secrets));
  ctx.state.gatePort = await awaitReady(ctx, gate);
  ctx.logger.info("gate ready", { port: ctx.state.gatePort });
  const ui = spawnChild(ctx, "ui", ctx.uiMain, uiBoot(ctx, secrets, uiHostsFor(ctx), labels));
  ctx.state.uiPort = await awaitReady(ctx, ui);
  ctx.logger.info("ui ready", { port: ctx.state.uiPort });
  if (ctx.config.remote.mode === "tailscale-serve") await startTailscale(ctx);
  const ts = ctx.config.remote.mode === "tailscale-serve";
  const baseUrl = ts
    ? `https://${ctx.state.dns}:${ctx.config.remote.servePort}`
    : `http://127.0.0.1:${ctx.state.uiPort}`;
  const link = buildPairLink({
    baseUrl,
    pairKey: secrets.pairKey,
    fragment: ctx.config.ui.pairFragment,
  });
  ctx.state.pairLinkFile = await writePairLinkFile(ctx.runDir, link);
  // Write the token before stack.json: a reader that sees the record must be able to probe it.
  await writeAgentToken(ctx.agentTokenFile, secrets.agentToken);
  const pidStart = processStartTime(process.pid);
  await writeStackFile(ctx.config.home, {
    pid: process.pid,
    ...(pidStart === null ? {} : { pidStart }),
    agentPort: ctx.state.gatePort,
    agentTokenFile: ctx.agentTokenFile,
    startedAt: new Date(ctx.now()).toISOString(),
  });
  ctx.print(`READY pair_link_file=${ctx.state.pairLinkFile}`);
  ctx.logger.info("stack ready", {
    pairLinkFile: ctx.state.pairLinkFile,
    gatePort: ctx.state.gatePort,
    uiPort: ctx.state.uiPort,
  });
}

/**
 * @param {Ctx} ctx
 * @param {string} sig
 */
function registerSignal(ctx, sig) {
  const fn = () => void stopAll(ctx, `signal ${sig}`);
  ctx.state.signalFns.set(sig, fn);
  ctx.onSignal(sig, fn);
}

/** @param {Ctx} ctx */
function registerSignals(ctx) {
  for (const sig of ctx.signals) registerSignal(ctx, sig);
}

/** @param {Ctx} ctx */
function unregisterSignals(ctx) {
  for (const [sig, fn] of ctx.state.signalFns) ctx.offSignal(sig, fn);
  ctx.state.signalFns.clear();
}

/**
 * Run the stack in the foreground until it stops (signal, child exit, pair-window expiry
 * with nobody paired). Never restarts anything.
 *
 * @param {Ctx} ctx
 * @returns {Promise<SupervisorResult>}
 */
async function runStack(ctx) {
  const { secrets, registry } = await preflight(ctx);
  ctx.state.secrets = secrets;
  ctx.state.startedAt = ctx.now();
  ctx.onStop = (reason, code) => stopAll(ctx, reason, code);
  registerSignals(ctx);
  try {
    // A stop may have been requested while preflight was still running (a test cleanup
    // signal, or a second signal racing the first). Never boot children after that.
    if (ctx.state.stopping) {
      await ctx.state.stopPromise;
      return {
        code: ctx.state.exitCode,
        reason: ctx.state.stopReason,
        pairLinkFile: ctx.state.pairLinkFile,
      };
    }
    if (ctx.config.remote.mode === "tailscale-serve") {
      ctx.state.dns = await tailscaleDnsName({ bin: ctx.tailscaleBin, exec: ctx.exec });
    }
    await bootStack(ctx, secrets, registry);
    while (!ctx.state.stopping) {
      await ctx.sleep(ctx.pairPollMs);
      if (!ctx.state.paired && ctx.now() - ctx.state.startedAt >= ctx.pairWindowMs) {
        void stopAll(ctx, "pair window expired with no pairing");
      }
    }
    await ctx.state.stopPromise;
    return {
      code: ctx.state.exitCode,
      reason: ctx.state.stopReason,
      pairLinkFile: ctx.state.pairLinkFile,
    };
  } catch (err) {
    await stopAll(ctx, `startup failed: ${errText(err)}`, 1);
    if (err instanceof UsageError || err instanceof ConfigError) throw err;
    return {
      code: 1,
      reason: ctx.state.stopReason,
      pairLinkFile: ctx.state.pairLinkFile,
      error: err instanceof Error ? err : new Error(errText(err)),
    };
  } finally {
    unregisterSignals(ctx);
  }
}

/**
 * Create the supervisor for one stack run.
 *
 * @param {object} opts
 * @param {Config} opts.config Effective, validated config (PLAN §5.1).
 * @param {readonly string[]} opts.siteIds Selected site ids (validated against the registry).
 * @param {SupervisorDeps} [opts.deps]
 * @returns {{ run: () => Promise<SupervisorResult>, signal: (sig: string) => void }}
 */
export function createSupervisor({ config, siteIds, deps = {} }) {
  const ctx = resolveCtx(config, siteIds, deps);
  return {
    run: () => runStack(ctx),
    signal: (sig) => {
      void stopAll(ctx, `signal ${sig}`);
    },
  };
}
