/**
 * Frame (JPEG screenshot) source with the documented throttling semantics (PLAN §5.5).
 *
 * Purpose: a phone that polls `frame` must not queue unbounded browser work.
 *
 * Invariants this module protects:
 * - at most one screenshot is in flight; concurrent callers share it;
 * - a frame produced less than `reuseMs` ago is served from memory (300 ms);
 * - all time comes from the injected clock, so tests need no sleeps;
 * - a missing session fails closed with `LockedError` instead of a blank image.
 */

import { LockedError } from "../errors.mjs";

/**
 * @typedef {object} FrameSource
 * @property {() => Promise<Buffer>} get Cached JPEG buffer.
 * @property {() => void} clear Drop the cached buffer (pair/shutdown).
 * @property {() => void} invalidate The page changed (the phone tapped, scrolled, typed): the next
 *   `get` takes a new screenshot, and one already in flight is not kept as the current frame.
 */

/**
 * @param {object} options
 * @param {() => import("./engine/types.mjs").Session | null} options.getSession
 * @param {() => number} options.now
 * @param {number} [options.reuseMs]
 * @returns {FrameSource}
 */
export function createFrameSource(options) {
  const reuseMs = options.reuseMs ?? 300;
  /** @type {Buffer | null} */
  let buffer = null;
  let at = 0;
  /** @type {Promise<Buffer> | null} */
  let inFlight = null;
  let generation = 0;

  return {
    async get() {
      const session = options.getSession();
      if (!session) throw new LockedError("gate: no browser while locked");
      if (buffer && options.now() - at < reuseMs) return buffer;
      if (!inFlight) {
        const started = generation;
        inFlight = Promise.resolve()
          .then(() => session.screenshot())
          .then((shot) => {
            if (started === generation) {
              buffer = shot;
              at = options.now();
            }
            return shot;
          })
          .finally(() => {
            inFlight = null;
          });
      }
      return inFlight;
    },
    clear() {
      buffer = null;
      at = 0;
      inFlight = null;
      generation += 1;
    },
    invalidate() {
      buffer = null;
      at = 0;
      inFlight = null;
      generation += 1;
    },
  };
}
