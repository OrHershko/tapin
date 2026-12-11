/**
 * UI server library entry point (PLAN §5.7): `startUi(boot, deps)`.
 *
 * Purpose: wire the validated boot message to the pairing state, the session store, the gate
 * client, the vault gate and the HTTP server, and expose `{port, close, getState}`.
 *
 * Invariants this module protects:
 * - Listens on 127.0.0.1 only; the port is the boot config value unless a test passes
 *   `deps.port` (0 = ephemeral). The real port is returned and used for Host matching.
 * - `close(reason)` is idempotent; it stops accepting connections, wakes idle keep-alives and
 *   forces the rest after a short grace, then calls `deps.onClose` once.
 * - The lockout burn closes the server and clears the session; the entry point turns that into
 *   process exit 1 so the supervisor stops the whole stack (I7).
 * - The page module is loaded lazily so a missing page cannot stop the server from answering the
 *   boot probe or `/open`; the failure is logged and surfaces as 500 on page routes.
 */

import crypto from "node:crypto";

import { createLogger } from "../logger.mjs";
import { ensureVaultDir } from "../vault/index.mjs";
import { validateBoot } from "./boot.mjs";
import { createPairingManager } from "./pairing.mjs";
import { createGateClient } from "./proxy.mjs";
import { createUiServer } from "./server.mjs";
import { createSessionStore } from "./session.mjs";
import { createVaultContext } from "./vault-gate.mjs";

// The page module is owned by another task (W1j) and may legitimately be absent on a branch that
// only changes the server. Building the specifier at runtime keeps static resolvers (eslint,
// tsc) from treating that as a hard dependency while `deps.page` stays injectable for tests.
const PAGE_MODULE_DEFAULT = [".", "page", "index.mjs"].join("/");

/**
 * @typedef {object} UiDeps
 * @property {import("../logger.mjs").Logger} [logger]
 * @property {() => number} [now]
 * @property {(size: number) => Buffer} [rng]
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {typeof globalThis.fetch} [fetch]
 * @property {import("./server.mjs").PageModule} [page] Injected page module (tests).
 * @property {string} [pageModuleSpecifier] Module specifier for the default page loader (tests).
 * @property {number} [port] Listen port override; 0 selects an ephemeral port (tests).
 * @property {(reason: string) => void} [onClose] Called once after the server is closed.
 * @property {(count: number) => void} [onPaired] Called after each successful pairing.
 * @property {{ socketTimeoutMs?: number, maxConnections?: number }} [limits] Test overrides.
 */

/**
 * @typedef {object} UiState
 * @property {number} pairedCount
 * @property {number} reservedCount
 * @property {boolean} pairingClosed
 * @property {boolean} burned
 * @property {number} windowExpiresAt
 * @property {boolean} sessionActive
 * @property {boolean} gateBusy
 * @property {boolean} enrollSecretPending
 * @property {boolean} closed
 * @property {string} reason
 * @property {number} port
 */

/**
 * @typedef {object} UiHandle
 * @property {number} port
 * @property {(reason?: string) => Promise<void>} close
 * @property {() => UiState} getState
 */

/**
 * @typedef {object} CloseState
 * @property {boolean} closed
 * @property {string} reason
 * @property {Promise<void> | null} promise
 * @property {((reason?: string) => Promise<void>) | null} close
 */

/**
 * @param {import("node:http").Server} server
 * @param {number} port
 * @returns {Promise<void>}
 */
function listenOn(server, port) {
  return new Promise((resolve, reject) => {
    /** @param {Error} err */
    const onError = (err) => reject(err);
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", onError);
      resolve(undefined);
    });
  });
}

/**
 * @param {import("node:http").Server} server
 * @param {import("../logger.mjs").Logger} logger
 * @param {CloseState} state
 * @param {((reason: string) => void) | undefined} onClose
 * @returns {(reason?: string) => Promise<void>}
 */
function makeClose(server, logger, state, onClose) {
  return function close(reason = "requested") {
    if (state.promise !== null) return state.promise;
    state.closed = true;
    state.reason = reason;
    state.promise = new Promise((resolve) => {
      server.close(() => resolve(undefined));
      server.closeIdleConnections();
      const timer = setTimeout(() => server.closeAllConnections(), 250);
      timer.unref();
    }).then(() => {
      logger.info("ui stopped", { reason });
      if (onClose) onClose(reason);
    });
    return state.promise;
  };
}

/**
 * @param {UiDeps} deps
 * @returns {() => Promise<import("./server.mjs").PageModule>}
 */
function createPageLoader(deps) {
  /** @type {Promise<import("./server.mjs").PageModule> | null} */
  let promise = null;
  return () => {
    if (promise === null) {
      promise = deps.page
        ? Promise.resolve(deps.page)
        : import(deps.pageModuleSpecifier ?? PAGE_MODULE_DEFAULT).then(
            (module) => /** @type {import("./server.mjs").PageModule} */ (module),
          );
    }
    return promise;
  };
}

/**
 * @param {UiDeps} deps
 * @returns {{ logger: import("../logger.mjs").Logger, now: () => number, rng: (size: number) => Buffer, sleep: (ms: number) => Promise<void>, fetchImpl: typeof globalThis.fetch, deps: UiDeps }}
 */
function normalizeDeps(deps) {
  return {
    logger: deps.logger ?? createLogger({ bindings: { component: "ui" } }),
    now: deps.now ?? Date.now,
    rng: deps.rng ?? crypto.randomBytes,
    sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    fetchImpl: deps.fetch ?? globalThis.fetch,
    deps,
  };
}

/**
 * @param {import("./boot.mjs").UiBoot} cfg
 * @param {ReturnType<typeof normalizeDeps>} parts
 * @param {CloseState} closeState
 * @param {{ listenPort: number }} runtime
 * @returns {{ logger: import("../logger.mjs").Logger, pairing: import("./pairing.mjs").PairingManager, vault: import("./vault-gate.mjs").VaultContext, server: import("node:http").Server }}
 */
function createComponents(cfg, parts, closeState, runtime) {
  const { logger, now, rng, sleep, fetchImpl, deps } = parts;
  const sessions = createSessionStore(rng);
  const pairing = createPairingManager({
    pairKey: cfg.secrets.pairKey,
    maxPairings: cfg.config.ui.maxPairings,
    pairWindowMin: cfg.config.ui.pairWindowMin,
    now,
    sessions,
  });
  const gate = createGateClient({
    port: cfg.gatePort,
    phoneToken: cfg.secrets.phoneToken,
    fetch: fetchImpl,
    logger,
  });
  const vault = createVaultContext({
    vaultDir: cfg.vaultDir,
    siteIds: Object.keys(cfg.siteLabels),
    now,
    sleep,
    rng,
    logger,
    gate,
    onUnlocked: () => pairing.closeForDone(),
    onBurn: () => {
      pairing.burn();
      logger.error("pairing burned after lockout");
      if (closeState.close) void closeState.close("lockout");
    },
  });
  const server = createUiServer({
    boot: cfg,
    pairing,
    sessions,
    vault,
    gate,
    page: createPageLoader(deps),
    rng,
    onPaired: deps.onPaired,
    logger,
    listenPort: () => runtime.listenPort,
    limits: deps.limits,
  });
  return { logger, pairing, vault, server };
}

/**
 * Start the phone UI server.
 *
 * @param {unknown} boot Raw boot message (validated here).
 * @param {UiDeps} [deps]
 * @returns {Promise<UiHandle>}
 */
export async function startUi(boot, deps = {}) {
  const cfg = validateBoot(boot);
  ensureVaultDir(cfg.vaultDir);
  const parts = normalizeDeps(deps);
  const closeState = /** @type {CloseState} */ ({
    closed: false,
    reason: "",
    promise: null,
    close: null,
  });
  const runtime = { listenPort: 0 };
  const components = createComponents(cfg, parts, closeState, runtime);
  const { logger, pairing, vault, server } = components;
  // Install the close path before accepting connections so a lockout burn during the first
  // request can never find `closeState.close` empty.
  const close = makeClose(server, logger, closeState, deps.onClose);
  closeState.close = close;

  await listenOn(server, deps.port ?? cfg.config.ui.port);
  const address = server.address();
  runtime.listenPort = typeof address === "object" && address !== null ? address.port : 0;
  logger.info("ui listening", { port: runtime.listenPort });

  return {
    port: runtime.listenPort,
    close,
    getState() {
      const pairingState = pairing.getState();
      const vaultState = vault.getState();
      return {
        ...pairingState,
        burned: vaultState.burned,
        gateBusy: vaultState.gateBusy,
        enrollSecretPending: vaultState.enrollSecretPending,
        closed: closeState.closed,
        reason: closeState.reason,
        port: runtime.listenPort,
      };
    },
  };
}
