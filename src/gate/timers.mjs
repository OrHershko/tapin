/**
 * Gate timers: TTL, idle expiry, unlock-window hard stop and the periodic save (PLAN §4/I7).
 *
 * Purpose: every time-based shutdown of the gate, with the clock and the timer primitives
 * injected so tests never sleep.
 *
 * Invariants this module protects:
 * - the idle timer is refreshed only by `touch()`; `frame`/`status` never call it;
 * - the unlock window is a hard stop measured from a successful unlock;
 * - TTL is measured from gate start;
 * - `stop()` clears every pending timer and is idempotent;
 * - the periodic save reschedules itself only while the service is running.
 */

/**
 * Minimal scheduler seam. The default implementation wraps the Node globals.
 *
 * @typedef {object} Scheduler
 * @property {() => number} now Epoch milliseconds.
 * @property {(callback: () => void, delayMs: number) => unknown} setTimeout
 * @property {(handle: unknown) => void} clearTimeout
 */

/**
 * @typedef {object} TimerOptions
 * @property {Scheduler} scheduler
 * @property {number} ttlMs
 * @property {number} idleMs
 * @property {number} unlockMs
 * @property {number} saveMs
 * @property {() => void} onTtl
 * @property {() => void} onIdle
 * @property {() => void} onUnlockExpired
 * @property {() => void} onSave
 */

/**
 * @typedef {object} Timers
 * @property {() => void} start Start TTL, idle and periodic save.
 * @property {() => void} touch Refresh the idle deadline (real action only).
 * @property {() => void} startUnlockWindow Arm the hard stop for this unlock.
 * @property {() => void} stop Clear every pending timer.
 */

/** @typedef {{ set: (callback: () => void, delayMs: number) => void, clear: () => void }} TimerSlot */

/** @returns {Scheduler} The real clock and Node timers. */
export function createSystemScheduler() {
  return {
    now: () => Date.now(),
    setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimeout: (handle) => clearTimeout(/** @type {NodeJS.Timeout} */ (handle)),
  };
}

/**
 * @param {Scheduler} scheduler
 * @returns {TimerSlot}
 */
function createSlot(scheduler) {
  /** @type {unknown} */
  let handle = null;
  return {
    set(callback, delayMs) {
      if (handle !== null) scheduler.clearTimeout(handle);
      handle = null;
      if (delayMs > 0) {
        handle = scheduler.setTimeout(() => {
          handle = null;
          callback();
        }, delayMs);
      }
    },
    clear() {
      if (handle !== null) {
        scheduler.clearTimeout(handle);
        handle = null;
      }
    },
  };
}

/**
 * @param {TimerOptions} options
 * @returns {Timers}
 */
export function createTimers(options) {
  const ttl = createSlot(options.scheduler);
  const idle = createSlot(options.scheduler);
  const unlock = createSlot(options.scheduler);
  const save = createSlot(options.scheduler);
  let running = false;

  function scheduleIdle() {
    idle.clear();
    if (running && options.idleMs > 0) idle.set(options.onIdle, options.idleMs);
  }

  function scheduleSave() {
    save.clear();
    if (!running || options.saveMs <= 0) return;
    save.set(() => {
      options.onSave();
      scheduleSave();
    }, options.saveMs);
  }

  return {
    start() {
      if (running) return;
      running = true;
      if (options.ttlMs > 0) ttl.set(options.onTtl, options.ttlMs);
      scheduleIdle();
      scheduleSave();
    },
    touch: scheduleIdle,
    startUnlockWindow() {
      unlock.clear();
      if (running && options.unlockMs > 0) unlock.set(options.onUnlockExpired, options.unlockMs);
    },
    stop() {
      if (!running) return;
      running = false;
      ttl.clear();
      idle.clear();
      unlock.clear();
      save.clear();
    },
  };
}
