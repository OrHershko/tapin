/**
 * Stop-all semantics of the supervisor (PLAN §5.7, I7, F4).
 *
 * Invariants this module protects:
 * - ANY child exit, signal (SIGINT/SIGTERM/SIGHUP, SIGBREAK on win32) or pair-window expiry
 *   stops EVERYTHING — nothing is ever restarted. Concurrent triggers coalesce into one
 *   stop (idempotent).
 * - Shutdown order (F4): POST close to the gate (2.5 s timeout) so it can save the vault
 *   FIRST; wait for the gate child to exit (its own bounded vault save is 8 s) within the
 *   overall `shutdownWaitMs` ceiling; only then end the remaining children's stdin, wait
 *   again, kill what is left, `tailscale serve --https=<port> off`, and remove the
 *   pair-link file, stack.json, agent.token and stack.lock.
 * - Ending stdin before the gate finished its save is what cut the documented 8-10 s save
 *   down to ~2 s (the gate force-exits 2 s after EOF); this module never does that.
 * - The run dir is left empty after every exit path.
 */

import { rm } from "node:fs/promises";

import { removePairLinkFile } from "./links.mjs";
import { releaseStackLock } from "./lock.mjs";
import { removeStackFile } from "./stack-file.mjs";

/** @typedef {import("./types.mjs").Ctx} Ctx */

/** @param {unknown} e @returns {string} */
function errText(e) {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Ask the gate to close (vault save + browser close) before any kill. Best effort: the
 * wait/kill that follow still shut everything down. Returns true only when the gate
 * answered with a 2xx, i.e. when waiting for its orderly exit is meaningful.
 *
 * @param {Ctx} ctx
 * @returns {Promise<boolean>}
 */
async function postClose(ctx) {
  const { state } = ctx;
  if (state.gatePort <= 0 || state.secrets === null) return false;
  try {
    const res = await ctx.fetch(
      `http://127.0.0.1:${state.gatePort}/${state.secrets.agentToken}/close`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(ctx.closeTimeoutMs),
      },
    );
    return res.status >= 200 && res.status < 300;
  } catch (err) {
    // logged for diagnosis; the wait/kill below still shuts the children down
    ctx.logger.debug("close POST to gate failed", { reason: errText(err) });
    return false;
  }
}

/**
 * Wait for the gate child to exit (its close handler owns the vault save). Bounded by the
 * overall shutdown deadline; the caller then ends stdin and kills whatever remains.
 *
 * @param {Ctx} ctx
 * @param {number} deadline absolute `ctx.now()` deadline.
 * @returns {Promise<void>}
 */
async function waitForGateExit(ctx, deadline) {
  while (ctx.state.children.has("gate") && ctx.now() < deadline) await ctx.sleep(50);
}

/**
 * End every remaining child's stdin (PLAN §5.7: EOF means the supervisor is gone) and wait
 * for exits until the shared deadline.
 *
 * @param {Ctx} ctx
 * @param {number} deadline absolute `ctx.now()` deadline.
 * @returns {Promise<void>}
 */
async function endStdinAndWait(ctx, deadline) {
  for (const rec of [...ctx.state.children.values()]) {
    try {
      rec.child.stdin?.end();
    } catch {
      // stdin already closed
    }
  }
  while (ctx.state.children.size > 0 && ctx.now() < deadline) await ctx.sleep(50);
}

/**
 * Kill whatever is still alive and give it the rest of the shared deadline to exit.
 *
 * @param {Ctx} ctx
 * @param {number} deadline absolute `ctx.now()` deadline.
 * @returns {Promise<void>}
 */
async function killChildren(ctx, deadline) {
  for (const rec of [...ctx.state.children.values()]) {
    try {
      rec.child.kill();
    } catch {
      // already dead
    }
  }
  while (ctx.state.children.size > 0 && ctx.now() < deadline) await ctx.sleep(20);
}

/**
 * Coalescing stop-all: the first trigger wins, later ones return the same promise.
 *
 * @param {Ctx} ctx
 * @param {string} reason
 * @param {number} [code] Exit code for this trigger (default 0 = clean stop).
 * @returns {Promise<void>}
 */
export function stopAll(ctx, reason, code = 0) {
  if (ctx.state.stopping) return /** @type {Promise<void>} */ (ctx.state.stopPromise);
  ctx.state.stopping = true;
  ctx.state.stopReason = reason;
  ctx.state.exitCode = code;
  ctx.logger.info("stopping", { reason });
  ctx.state.stopPromise = doStop(ctx);
  return ctx.state.stopPromise;
}

/**
 * The stop sequence itself (see module header).
 *
 * @param {Ctx} ctx
 * @returns {Promise<void>}
 */
async function doStop(ctx) {
  const { state } = ctx;
  const deadline = ctx.now() + ctx.shutdownWaitMs;
  const closing = await postClose(ctx);
  if (closing) await waitForGateExit(ctx, deadline);
  await endStdinAndWait(ctx, deadline);
  await killChildren(ctx, deadline);
  if (state.serve !== null) await state.serve.stop();
  await removePairLinkFile(ctx.runDir);
  await removeStackFile(ctx.config.home);
  await rm(ctx.agentTokenFile, { force: true });
  await releaseStackLock(ctx.runDir, state.lockFd);
  state.lockFd = null;
  ctx.logger.info("stopped", { reason: state.stopReason });
}
