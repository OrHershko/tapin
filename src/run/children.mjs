/**
 * Child-process management for the supervisor (PLAN §5.7): spawn, boot protocol, readiness.
 *
 * Invariants this module protects:
 * - Secrets NEVER travel in argv or env: the child gets ONE JSON boot line on stdin, written
 *   immediately after spawn and never closed while the stack runs (stdin EOF = supervisor
 *   died, the child shuts down by itself).
 * - Readiness is a `{"event":"ready","port":n}` stdout JSON line with a timeout (default
 *   20 s); failures produce a precise error naming the child with its REDACTED stderr tail.
 * - The pair-window watch reads `{"event":"paired","count":n}` stdout lines from the UI child
 *   (addition to §5.7, documented in docs/supervisor.md).
 */

import { TapinError } from "../errors.mjs";
import { redactText } from "../logger.mjs";
import { writePrivateFile } from "./file-write.mjs";

/** @typedef {import("./types.mjs").Ctx} Ctx */
/** @typedef {import("./types.mjs").State} State */

/** Maximum bytes buffered for one child stdout line (R2-11); exceeding it stops the stack. */
export const MAX_CHILD_LINE_BYTES = 1024 * 1024;

/**
 * @typedef {object} ChildRec
 * @property {string} name Child role name ("gate" | "ui").
 * @property {import("node:child_process").ChildProcess} child
 * @property {string} stderrTail Last ~4000 chars of stderr (redacted when used in errors).
 * @property {Promise<number>} ready Resolves with the port from the ready event.
 * @property {(port: number) => void} resolveReady
 * @property {(err: Error) => void} rejectReady
 * @property {boolean} readySettled
 * @property {boolean} lineOverflow True once an over-cap stdout line was rejected.
 * @property {{ code: number | null, sig: string | null } | null} exited
 */

/** @param {unknown} e @returns {string} */
function errText(e) {
  return e instanceof Error ? e.message : String(e);
}

/**
 * The one-line gate boot message (secrets included — stdin only, never argv/env).
 * @param {Ctx} ctx
 * @param {import("./tokens.mjs").Secrets} secrets
 * @returns {Record<string, unknown>}
 */
export function gateBoot(ctx, secrets) {
  return {
    role: "gate",
    config: ctx.config,
    secrets: { agentToken: secrets.agentToken, phoneToken: secrets.phoneToken },
    sites: [...ctx.siteIds],
    startSite: ctx.siteIds[0],
    vaultDir: ctx.vaultDir,
    outDir: ctx.runDir,
  };
}

/**
 * The one-line UI boot message.
 * @param {Ctx} ctx
 * @param {import("./tokens.mjs").Secrets} secrets
 * @param {string[]} uiHosts
 * @param {Record<string, string>} siteLabels
 * @returns {Record<string, unknown>}
 */
export function uiBoot(ctx, secrets, uiHosts, siteLabels) {
  return {
    role: "ui",
    config: ctx.config,
    secrets: { phoneToken: secrets.phoneToken, pairKey: secrets.pairKey },
    gatePort: ctx.state.gatePort,
    vaultDir: ctx.vaultDir,
    uiHosts,
    siteLabels,
  };
}

/**
 * uiHosts per PLAN §5.7: tailscale DNS name with and without port, or loopback hosts for
 * mode none, plus the configured `ui.hosts`.
 * @param {Ctx} ctx
 * @returns {string[]}
 */
export function uiHostsFor(ctx) {
  /** @type {string[]} */
  const hosts = [];
  const ts = ctx.config.remote.mode === "tailscale-serve";
  const dns = ctx.state.dns ?? "";
  if (ts) {
    hosts.push(`${dns}:${ctx.config.remote.servePort}`);
    if (ctx.config.remote.servePort === 443) hosts.push(dns);
  } else if (ctx.config.ui.port === 0) {
    // Ephemeral port (tests/fabricated config): a `host:0` entry is invalid and would be
    // rejected by the UI boot validator; a bare host matches whatever port it binds.
    hosts.push("127.0.0.1", "localhost");
  } else {
    hosts.push(`127.0.0.1:${ctx.config.ui.port}`, `localhost:${ctx.config.ui.port}`);
  }
  return [...hosts, ...ctx.config.ui.hosts];
}

/**
 * @param {string} name
 * @param {ChildRec} rec
 * @returns {TapinError}
 */
export function childError(name, rec) {
  const exited = rec.exited;
  const exit =
    exited === null ? "" : ` (exited code=${exited.code} signal=${exited.sig ?? "none"})`;
  const tail = redactText(rec.stderrTail.trim());
  const tailPart = tail === "" ? "" : `; stderr tail: ${tail}`;
  return new TapinError(`child "${name}" failed before ready${exit}${tailPart}`, {
    code: "STACK_BOOT_FAILED",
  });
}

/**
 * Handle one stdout JSON line of a child (ready / paired / stopped).
 * @param {Ctx} ctx
 * @param {ChildRec} rec
 * @param {string} line
 */
export function handleChildLine(ctx, rec, line) {
  if (line.trim() === "") return;
  let ev;
  try {
    ev = JSON.parse(line);
  } catch {
    ctx.logger.debug("child stdout line is not JSON", { child: rec.name });
    return;
  }
  if (ev.event === "ready" && !rec.readySettled) {
    rec.readySettled = true;
    rec.resolveReady(Number(ev.port));
  } else if (ev.event === "paired") {
    ctx.state.paired = Number(ev.count) > 0;
    ctx.logger.debug("paired event", { child: rec.name, count: ev.count });
  } else if (ev.event === "stopped") {
    ctx.logger.debug("child stopped", {
      child: rec.name,
      reason: ev.reason,
      bootLines: ev.bootLines,
    });
  }
}

/**
 * Fail a child whose stdout produced a line above the cap, dropping the buffered bytes first.
 * @param {Ctx} ctx
 * @param {ChildRec} rec
 * @returns {void}
 */
function rejectOversizedLine(ctx, rec) {
  if (rec.lineOverflow) return;
  rec.lineOverflow = true;
  const reason = `stdout line exceeds the ${MAX_CHILD_LINE_BYTES}-byte cap`;
  const err = new TapinError(`child "${rec.name}" ${reason}`, { code: "STACK_BOOT_FAILED" });
  if (!rec.readySettled) {
    rec.readySettled = true;
    rec.rejectReady(err);
  }
  ctx.onStop(`${rec.name} ${reason}`, 1);
}

/**
 * Wire the child's stdout: one JSON event per line, with the line-size cap.
 * @param {Ctx} ctx
 * @param {ChildRec} rec
 * @param {NodeJS.ReadableStream} stream
 * @returns {void}
 */
function attachStdout(ctx, rec, stream) {
  let outBuf = "";
  stream.on("data", (/** @type {Buffer} */ chunk) => {
    if (rec.lineOverflow) return;
    outBuf += chunk;
    let idx;
    while ((idx = outBuf.indexOf("\n")) !== -1) {
      const line = outBuf.slice(0, idx);
      outBuf = outBuf.slice(idx + 1);
      handleChildLine(ctx, rec, line);
    }
    if (outBuf.length > MAX_CHILD_LINE_BYTES) {
      outBuf = "";
      rejectOversizedLine(ctx, rec);
    }
  });
}

/**
 * Spawn one child with piped stdio and write the ONE-line boot message to its stdin (kept
 * open). argv/env carry no secrets; the caller records spawn args in tests.
 * @param {Ctx} ctx
 * @param {string} name
 * @param {string} mainPath
 * @param {Record<string, unknown>} boot
 * @returns {ChildRec}
 */
export function spawnChild(ctx, name, mainPath, boot) {
  const child = ctx.spawn(process.execPath, [mainPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env },
  });
  /** @type {ChildRec} */
  const rec = {
    name,
    child,
    stderrTail: "",
    ready: new Promise(() => {}),
    resolveReady: () => {},
    rejectReady: () => {},
    readySettled: false,
    lineOverflow: false,
    exited: null,
  };
  rec.ready = new Promise((resolve, reject) => {
    rec.resolveReady = resolve;
    rec.rejectReady = reject;
  });
  attachStdout(ctx, rec, child.stdout);
  child.stderr.on("data", (/** @type {Buffer} */ chunk) => {
    rec.stderrTail = (rec.stderrTail + chunk).slice(-4000);
    // With TAPIN_LOG_LEVEL=debug the supervisor relays each child log line live (the child's own logger already
    // redacted it); otherwise stderr is only visible as the tail attached to a stop reason.
    for (const line of String(chunk).split("\n")) {
      if (line.trim() !== "")
        ctx.logger.debug("child log", { child: name, line: redactText(line) });
    }
  });
  child.on("error", (/** @type {Error} */ err) => {
    rec.exited = { code: null, sig: null };
    if (!rec.readySettled) {
      rec.readySettled = true;
      rec.rejectReady(childError(name, rec));
    }
    ctx.logger.debug("child spawn error", { child: name, reason: errText(err) });
    ctx.onStop(`${name} spawn error: ${errText(err)}`, 1);
  });
  child.on("exit", (/** @type {number | null} */ code, /** @type {string | null} */ sig) => {
    rec.exited = { code, sig };
    ctx.state.children.delete(name);
    if (!rec.readySettled) {
      rec.readySettled = true;
      rec.rejectReady(childError(name, rec));
    } else {
      // After ready, a child's stderr is the ONLY record of why it stopped (the gate/UI log their refusals
      // there). Dropping it made a lockout-burned UI look like a bare "exited code=1".
      const tail = redactText(rec.stderrTail.trim());
      const why = tail === "" ? "" : `; stderr tail: ${tail.slice(-800)}`;
      ctx.onStop(`${name} exited code=${code} signal=${sig ?? "none"}${why}`, 1);
    }
  });
  ctx.state.children.set(name, rec);
  child.stdin.write(`${JSON.stringify(boot)}\n`);
  ctx.logger.debug("child spawned", { child: name, pid: child.pid });
  return rec;
}

/**
 * Wait for the child's ready line with a timeout; the timeout error names the child and
 * carries the redacted stderr tail.
 * @param {Ctx} ctx
 * @param {ChildRec} rec
 * @returns {Promise<number>} The port from the ready event.
 */
export async function awaitReady(ctx, rec) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const exited = rec.exited;
      const exit =
        exited === null ? "" : ` (exited code=${exited.code} signal=${exited.sig ?? "none"})`;
      const tail = redactText(rec.stderrTail.trim());
      reject(
        new TapinError(
          `child "${rec.name}" did not report {"event":"ready"} within ${ctx.readyTimeoutMs} ms${exit}` +
            (tail === "" ? "" : `; stderr tail: ${tail}`),
          { code: "STACK_BOOT_FAILED" },
        ),
      );
    }, ctx.readyTimeoutMs);
  });
  try {
    return await Promise.race([rec.ready, timeout]);
  } finally {
    clearTimeout(/** @type {NodeJS.Timeout} */ (/** @type {unknown} */ (timer)));
  }
}

/**
 * Atomically write the agent token file (mode 0600), replacing a stale one.
 * @param {string} file
 * @param {string} token
 * @returns {Promise<void>}
 */
export async function writeAgentToken(file, token) {
  await writePrivateFile(file, `${token}\n`);
}
