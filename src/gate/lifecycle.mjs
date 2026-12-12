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
 * - save and browser close are bounded by a timeout: a hung engine can neither block the
 *   process forever nor stop the key zeroing and the `stopped` event;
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
        // not named "cookies": the logger redacts any key containing "cookie", which hid this count (it is a number, not a value)
        logger.info("vault saved", { saved: merged.cookies.length });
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

/** Default bound for one shutdown step (save, browser close). */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 8000;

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
 * @property {number} [shutdownTimeoutMs] Per-step bound; tests inject a small value.
 */

/**
 * Run one shutdown step, logging and moving on when it rejects or exceeds the timeout.
 *
 * @param {string} step
 * @param {number} timeoutMs
 * @param {Logger} logger
 * @param {() => Promise<unknown>} action
 * @returns {Promise<void>}
 */
async function boundedStep(step, timeoutMs, logger, action) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      logger.warn("shutdown step timed out", { step, timeoutMs });
      resolve(undefined);
    }, timeoutMs);
    timer.unref();
  });
  try {
    await Promise.race([action(), timeout]);
  } catch (error) {
    logger.debug("shutdown step failed", { step, error: serializeError(error) });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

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
    const timeoutMs = context.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    promise = (async () => {
      logger.info("closing", { reason });
      if (context.timers) context.timers.stop();
      await boundedStep("vault save", timeoutMs, logger, () => context.saveVault());
      zeroKeys(state);
      if (context.credentials) context.credentials.clear();
      context.credentials = null;
      context.frames.clear();
      const session = state.session;
      state.session = null;
      if (session) {
        await boundedStep("browser close", timeoutMs, logger, () => session.close());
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
