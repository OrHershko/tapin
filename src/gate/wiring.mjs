/**
 * Wiring of the gate parts (PLAN §5.7).
 *
 * Purpose: keep `startGate` short and testable by assembling state, frames, timers, the
 * save/shutdown lifecycle, the unlocker and the runtime object in one place.
 *
 * Invariants this module protects:
 * - the unlocker's success callback is the only place the active policy and the credential
 *   scope change, so a failed unlock never widens the navigation policy;
 * - the shutdown context holds the same frame source, timers and server the runtime uses;
 * - no browser is touched here.
 */

import { createCredentialAccess } from "./credential-access.mjs";
import { createFrameSource } from "./frames.mjs";
import { createGuardPolicy } from "./guard.mjs";
import { createShutdown, createVaultSaver } from "./lifecycle.mjs";
import { createGateState } from "./state.mjs";
import { createTimers } from "./timers.mjs";
import { createUnlocker } from "./unlock.mjs";

/**
 * @typedef {import("./boot.mjs").GateBoot} GateBoot
 * @typedef {import("./index.mjs").GateDeps} GateDeps
 * @typedef {import("./timers.mjs").Scheduler} Scheduler
 * @typedef {import("./state.mjs").GateState} GateState
 * @typedef {import("./lifecycle.mjs").ShutdownContext} ShutdownContext
 * @typedef {import("./server.mjs").GateRuntime} GateRuntime
 * @typedef {import("../sites/registry.mjs").Registry} Registry
 * @typedef {import("../logger.mjs").Logger} Logger
 */

/**
 * @param {object} options
 * @param {GateBoot} options.boot
 * @param {GateDeps} options.deps
 * @param {Logger} options.logger
 * @param {() => number} options.now
 * @param {Scheduler} options.scheduler
 * @param {Registry} options.registry
 * @param {string} options.vaultFile
 * @returns {{ state: GateState, context: ShutdownContext, shutdown: (reason?: string) => Promise<void>, timers: import("./timers.mjs").Timers, runtime: GateRuntime }}
 */
export function createWiring(options) {
  const { boot, deps, logger, now, scheduler, registry, vaultFile } = options;
  const state = createGateState();
  const frames = createFrameSource({ getSession: () => state.session, now });
  /** @type {ShutdownContext} */
  const context = {
    timers: null,
    credentials: null,
    frames,
    server: null,
    saveVault: async () => false,
    onStopped: deps.onStopped,
    shutdownTimeoutMs: deps.shutdownTimeoutMs,
  };
  const saveVault = createVaultSaver({ state, registry, vaultFile, logger });
  context.saveVault = saveVault;
  const shutdown = createShutdown(state, logger, context);
  const timers = createTimersFor(boot, scheduler, shutdown, saveVault);
  context.timers = timers;
  /** @type {{ policy: import("./guard.mjs").GuardPolicy }} */
  const active = { policy: createGuardPolicy({}) };
  const unlock = createUnlockerFor({
    boot,
    engine: deps.engine,
    logger,
    now,
    registry,
    vaultFile,
    state,
    context,
    active,
  });
  const runtime = makeRuntime({
    boot,
    logger,
    now,
    registry,
    vaultFile,
    state,
    frames,
    timers,
    shutdown,
    saveVault,
    unlock,
    context,
    active,
  });
  return { state, context, shutdown, timers, runtime };
}

/**
 * @param {GateBoot} boot
 * @param {Scheduler} scheduler
 * @param {(reason?: string) => Promise<void>} shutdown
 * @param {() => Promise<boolean>} saveVault
 * @returns {import("./timers.mjs").Timers}
 */
function createTimersFor(boot, scheduler, shutdown, saveVault) {
  return createTimers({
    scheduler,
    ttlMs: boot.config.ttlMin * 60 * 1000,
    idleMs: boot.config.idleMin * 60 * 1000,
    unlockMs: boot.config.unlockMin * 60 * 1000,
    saveMs: 5 * 60 * 1000,
    onTtl: () => void shutdown("ttl"),
    onIdle: () => void shutdown("idle"),
    onUnlockExpired: () => void shutdown("unlock window over"),
    onSave: () => void saveVault(),
  });
}

/**
 * @param {object} options
 * @param {GateBoot} options.boot
 * @param {import("./engine/types.mjs").Engine} options.engine
 * @param {Logger} options.logger
 * @param {() => number} options.now
 * @param {Registry} options.registry
 * @param {string} options.vaultFile
 * @param {GateState} options.state
 * @param {ShutdownContext} options.context
 * @param {{ policy: import("./guard.mjs").GuardPolicy }} options.active
 * @returns {(body: Record<string, unknown>, kind: "passphrase" | "vaultkey") => Promise<boolean>}
 */
function createUnlockerFor(options) {
  const { boot, engine, state, context, active } = options;
  return createUnlocker({
    state,
    boot,
    registry: options.registry,
    engine,
    logger: options.logger,
    now: options.now,
    vaultFile: options.vaultFile,
    onUnlocked: ({ policy, session, sites }) => {
      active.policy = policy;
      context.credentials = createCredentialAccess({
        registry: options.registry,
        selected: sites,
        startSite: boot.startSite,
        session,
        enabled: boot.config.agent.unsafeCredentialAccess,
        now: options.now,
        shouldRecord: () => state.phase === "unlocked" && state.agentGate,
      });
    },
    startUnlockWindow: () => options.context.timers?.startUnlockWindow(),
  });
}

/**
 * @param {object} options
 * @param {GateState} options.state
 * @param {GateBoot} options.boot
 * @param {Registry} options.registry
 * @param {Logger} options.logger
 * @param {() => number} options.now
 * @param {import("./frames.mjs").FrameSource} options.frames
 * @param {import("./timers.mjs").Timers} options.timers
 * @param {string} options.vaultFile
 * @param {(reason?: string) => Promise<void>} options.shutdown
 * @param {() => Promise<boolean>} options.saveVault
 * @param {(body: Record<string, unknown>, kind: "passphrase" | "vaultkey") => Promise<boolean>} options.unlock
 * @param {ShutdownContext} options.context
 * @param {{ policy: import("./guard.mjs").GuardPolicy }} options.active
 * @returns {GateRuntime}
 */
function makeRuntime(options) {
  return {
    state: options.state,
    config: options.boot.config,
    registry: options.registry,
    logger: options.logger,
    secrets: options.boot.secrets,
    now: options.now,
    frames: options.frames,
    timers: options.timers,
    vaultFile: options.vaultFile,
    bootSites: options.boot.sites,
    startSite: options.boot.startSite,
    shutdown: options.shutdown,
    saveVault: options.saveVault,
    unlock: options.unlock,
    credentials: () => options.context.credentials,
    policy: () => options.active.policy,
  };
}
