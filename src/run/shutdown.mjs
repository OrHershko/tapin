/**
 * Stop-all semantics of the supervisor (PLAN §5.7, I7).
 *
 * Invariants this module protects:
 * - ANY child exit, signal (SIGINT/SIGTERM/SIGHUP, SIGBREAK on win32) or pair-window expiry
 *   stops EVERYTHING — nothing is ever restarted. Concurrent triggers coalesce into one
 *   stop (idempotent).
 * - Shutdown order: POST close to the gate (2.5 s timeout) so the vault is saved before the
 *   browser closes, wait <= 10 s for the children to exit, kill what is left, `tailscale
 *   serve --https=<port> off`, then remove the pair-link file, stack.json and agent.token.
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
 * wait/kill that follow still shut everything down.
 *
 * @param {Ctx} ctx
 * @returns {Promise<void>}
 */
async function postClose(ctx) {
  const { state } = ctx;
  if (state.gatePort <= 0 || state.secrets === null) return;
  try {
    await ctx.fetch(`http://127.0.0.1:${state.gatePort}/${state.secrets.agentToken}/close`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(ctx.closeTimeoutMs),
    });
  } catch (err) {
    // logged for diagnosis; the wait/kill below still shuts the children down
    ctx.logger.debug("close POST to gate failed", { reason: errText(err) });
  }
}

/**
 * End the children's stdin (protocol: EOF = supervisor dying, the child shuts down cleanly),
 * wait for exits up to shutdownWaitMs, then kill whatever is still alive.
 *
 * @param {Ctx} ctx
 * @returns {Promise<void>}
 */
async function killChildren(ctx) {
  const { state } = ctx;
  for (const rec of [...state.children.values()]) {
    try {
      rec.child.stdin?.end();
    } catch {
      // stdin already closed
    }
  }
  const deadline = ctx.now() + ctx.shutdownWaitMs;
  while (state.children.size > 0 && ctx.now() < deadline) await ctx.sleep(50);
  for (const rec of [...state.children.values()]) {
    try {
      rec.child.kill();
    } catch {
      // already dead
    }
  }
  const killDeadline = ctx.now() + 1000;
  while (state.children.size > 0 && ctx.now() < killDeadline) await ctx.sleep(20);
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
  await postClose(ctx);
  await killChildren(ctx);
  if (state.serve !== null) await state.serve.stop();
  await removePairLinkFile(ctx.runDir);
  await removeStackFile(ctx.config.home);
  await rm(ctx.agentTokenFile, { force: true });
  await releaseStackLock(ctx.runDir, state.lockFd);
  state.lockFd = null;
  ctx.logger.info("stopped", { reason: state.stopReason });
}
