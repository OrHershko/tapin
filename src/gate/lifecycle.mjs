/**
 * Gate save and shutdown lifecycle (PLAN §4/I5, §4/I6, §5.7).
 *
 * Purpose: keep the two operations that must happen in a precise order out of `index.mjs`:
 * merge-save before the key is zeroed, and an idempotent shutdown that coalesces concurrent
 * callers and removes nothing it does not own.
 *
 * Invariants this module protects:
 * - save only runs while the state is unlocked; it merges into the decrypted base state and
 *   never overwrites unselected sites (I6);
 * - concurrent saves share one in-flight promise; concurrent shutdowns share one promise;
 * - shutdown stops timers, waits for save, zeroes keys, clears the reqlog, closes the
 *   browser and the HTTP server, then reports once;
 * - save failures are logged without any state detail and do not block shutdown.
 */

import { serializeError } from "../errors.mjs";
import { encryptVaultWithKey, mergeProfileState, writeVaultAtomic } from "../vault/index.mjs";
import { PROFILE_SITE_TAG } from "../vault/index.mjs";
import { zeroKeys } from "./state.mjs";

/**
 * @typedef {import("./state.mjs").GateState} GateState
 * @typedef {import("../sites/registry.mjs").Registry} Registry
 * @typedef {import("../logger.mjs").Logger} Logger
 */

/**
 * @param {object} options
 * @param {GateState} options.state
 * @param {Registry} options.registry
 * @param {string} options.vaultFile
 * @param {Logger} options.logger
 * @returns {() => Promise<boolean>}
 */
export function createVaultSaver(options) {
  const { state, registry, vaultFile, logger } = options;
  /** @type {Promise<boolean> | null} */
  let saving = null;
  return function saveVault() {
    if (state.phase !== "unlocked" || !state.vaultKey || !state.vaultSalt || !state.session) {
      return Promise.resolve(false);
    }
    if (saving) return saving;
    const session = state.session;
    saving = (async () => {
      try {
        const current = await session.storageState();
        if (!state.vaultKey || !state.vaultSalt || state.phase !== "unlocked") return false;
        const merged = mergeProfileState(
          state.baseState,
          current,
          state.selected,
          /** @type {import("../vault/profile.mjs").Fingerprint | undefined} */ (
            state.fingerprint ?? undefined
          ),
          /** @type {Record<string, RegExp[]>} */ (
            /** @type {unknown} */ (registry.familyRegexes())
          ),
        );
        writeVaultAtomic(
          vaultFile,
          encryptVaultWithKey(merged, state.vaultKey, state.vaultSalt, PROFILE_SITE_TAG),
        );
        state.baseState = merged;
        logger.info("vault saved", { cookies: merged.cookies.length });
        return true;
      } catch {
        logger.warn("vault save failed"); // no detail: nothing from the state may reach the log
        return false;
      } finally {
        saving = null;
      }
    })();
    return saving;
  };
}

/**
 * Mutable handles shutdown needs; the gate fills them during startup and unlock.
 *
 * @typedef {object} ShutdownContext
 * @property {import("./timers.mjs").Timers | null} timers
 * @property {import("./credential-access.mjs").CredentialAccess | null} credentials
 * @property {import("./frames.mjs").FrameSource} frames
 * @property {import("node:http").Server | null} server
 * @property {() => Promise<boolean>} saveVault
 * @property {((reason: string) => void) | undefined} [onStopped]
 * @property {Promise<void> | null} [promise]
 */

/**
 * @param {GateState} state
 * @param {Logger} logger
 * @param {ShutdownContext} context
 * @returns {(reason?: string) => Promise<void>}
 */
export function createShutdown(state, logger, context) {
  /** @type {Promise<void> | null} */
  let promise = null;
  return function shutdown(reason = "requested") {
    if (promise) return promise;
    state.closing = true;
    promise = (async () => {
      logger.info("closing", { reason });
      if (context.timers) context.timers.stop();
      await context.saveVault();
      zeroKeys(state);
      if (context.credentials) context.credentials.clear();
      context.credentials = null;
      context.frames.clear();
      const session = state.session;
      state.session = null;
      if (session) {
        try {
          await session.close();
        } catch (error) {
          logger.debug("browser close failed", { error: serializeError(error) });
        }
      }
      if (context.server) {
        const server = context.server;
        await new Promise((resolve) => {
          server.close(() => resolve(undefined));
          server.closeAllConnections?.();
        });
      }
      try {
        context.onStopped?.(reason);
      } catch (error) {
        logger.debug("stopped callback failed", { error: serializeError(error) });
      }
    })();
    context.promise = promise;
    return promise;
  };
}
