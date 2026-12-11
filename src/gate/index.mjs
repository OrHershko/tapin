/**
 * Gate library entry point (PLAN §5.7).
 *
 * Purpose: `startGate(boot, deps)` validates the boot message, loads the site registry,
 * builds the gate parts, starts the loopback HTTP server and returns the handle the process
 * entry and tests use.
 *
 * Invariants this module protects:
 * - no browser is launched before a successful unlock (`unlock.mjs` owns that flow);
 * - the server binds 127.0.0.1 only;
 * - startup logs the `securityWarnings` banner before accepting requests;
 * - `getState()` exposes only the documented status fields (never keys or profile data);
 * - the returned `close()` is the one idempotent shutdown.
 */

import fs from "node:fs";

import { securityWarnings } from "../config.mjs";
import { createLogger } from "../logger.mjs";
import { loadSitesDir } from "../sites/registry.mjs";
import { PROFILE_FILE, ensureVaultDir, fpHash, resolveVaultFile } from "../vault/index.mjs";
import { BootError, validateBootMessage } from "./boot.mjs";
import { createGateServer } from "./server.mjs";
import { statusPayload } from "./state.mjs";
import { createSystemScheduler } from "./timers.mjs";
import { createWiring } from "./wiring.mjs";

/**
 * @typedef {import("./boot.mjs").GateBoot} GateBoot
 * @typedef {import("./timers.mjs").Scheduler} Scheduler
 */

/**
 * @typedef {object} GateDeps
 * @property {import("./engine/types.mjs").Engine} engine
 * @property {import("../logger.mjs").Logger} [logger]
 * @property {() => number} [now]
 * @property {Scheduler} [scheduler]
 * @property {() => Uint8Array} [rng] Accepted for the PLAN §5.7 dependency seam.
 * @property {(input: string, init?: unknown) => Promise<unknown>} [fetch] Accepted for the seam.
 * @property {(reason: string) => void} [onStopped]
 * @property {number} [shutdownTimeoutMs] Per-step shutdown bound (tests inject a small value).
 * @property {number} [connectionTimeoutMs] Incomplete-request reap timeout (tests inject a small value).
 */

/**
 * @typedef {object} GateHandle
 * @property {number} port
 * @property {(reason?: string) => Promise<void>} close
 * @property {() => Record<string, unknown>} getState
 * @property {Promise<void> | null} closed Latest shutdown promise (null before shutdown).
 */

/**
 * Start one gate process.
 *
 * @param {unknown} bootInput Raw boot message (validated here; main also validates early).
 * @param {GateDeps} deps
 * @returns {Promise<GateHandle>}
 * @throws {BootError} For an invalid boot message or a boot site missing from the registry.
 * @throws {TypeError} When the engine dependency is missing.
 */
export async function startGate(bootInput, deps) {
  const boot = validateBootMessage(bootInput);
  if (!deps || !deps.engine || typeof deps.engine.launch !== "function") {
    throw new TypeError("startGate requires an engine with launch()");
  }
  const logger = deps.logger ?? createLogger();
  const scheduler = deps.scheduler ?? createSystemScheduler();
  const now = deps.now ?? (() => scheduler.now());
  const registry = requireBootSites(boot);
  ensureVaultDir(boot.vaultDir);
  const vaultFile = resolveVaultFile(boot.vaultDir, PROFILE_FILE);
  for (const warning of securityWarnings(boot.config)) logger.warn(warning);
  const parts = createWiring({ boot, deps, logger, now, scheduler, registry, vaultFile });
  const built = createGateServer(parts.runtime, deps.connectionTimeoutMs);
  parts.context.server = built.server;
  await listen(built.server, boot.config.gate.port);
  built.server.on("error", (/** @type {Error} */ error) => {
    logger.error("server error", { error: String(error) });
    void parts.shutdown("server error");
  });
  const address = built.server.address();
  if (!address || typeof address === "string") {
    await parts.shutdown("listen failed");
    throw new Error("gate: could not determine the listening port");
  }
  parts.timers.start();
  return gateHandle(boot, parts, address.port, vaultFile);
}

/**
 * @param {GateBoot} boot
 * @returns {import("../sites/registry.mjs").Registry}
 * @throws {BootError} When a boot site id is not in the registry.
 */
function requireBootSites(boot) {
  const registry = loadSitesDir(boot.config.sitesDir);
  for (const id of boot.sites) {
    try {
      registry.get(id);
    } catch (error) {
      throw new BootError(`sites: unknown site id ${JSON.stringify(id)}`, { cause: error });
    }
  }
  return registry;
}

/**
 * @param {GateBoot} boot
 * @param {ReturnType<typeof createWiring>} parts
 * @param {number} port
 * @param {string} vaultFile
 * @returns {GateHandle}
 */
function gateHandle(boot, parts, port, vaultFile) {
  return {
    port,
    close: (reason = "requested") => parts.shutdown(reason),
    getState: () =>
      statusPayload(parts.state, {
        host: "",
        title: "",
        fp: fpHash(parts.state.fingerprint),
        vault: fs.existsSync(vaultFile),
        captured: 0,
      }),
    get closed() {
      return parts.context.promise ?? null;
    },
  };
}

/**
 * @param {import("node:http").Server} server
 * @param {number} port
 * @returns {Promise<void>}
 */
function listen(server, port) {
  return new Promise((resolve, reject) => {
    /** @param {Error} error @returns {void} */
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve(undefined);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}
