/**
 * Tailscale helper for `remote.mode = "tailscale-serve"` (PLAN §3.3, §5.7).
 *
 * Invariants this module protects:
 * - Only the `tailscale` CLI is used, and only `status --json`, `serve --https=<port> <url>`
 *   and `serve --https=<port> off` — never `--bg`, so the mapping lives exactly as long as the
 *   foreground child process.
 * - The binary path is injectable (`bin`); tests point it at a FAKE executable script and
 *   never at the real tailscale.
 * - `tailscaleDnsName` fails with a clear ConfigError when tailscale is missing, not
 *   running, MagicDNS is off or HTTPS certificates are off.
 * - `startServe(...).stop()` always runs `tailscale serve --https=<servePort> off` (also on
 *   shutdown/exit paths) so the port can never forward to something else later.
 */

import { spawn, spawnSync } from "node:child_process";

import { ConfigError } from "../errors.mjs";

/**
 * Result of an injected `exec` call: either raw stdout or a spawnSync-like result.
 * @typedef {string | { stdout?: string, status?: number | null, error?: unknown }} ExecResult
 */

/** @typedef {(bin: string, args: string[]) => ExecResult | Promise<ExecResult>} ExecFn */
/** @typedef {(bin: string, args: string[], opts: object) => import("node:child_process").ChildProcess} SpawnFn */
/** Minimal fetch shape (the global fetch satisfies it).
 * @typedef {(url: string, init?: { signal?: AbortSignal, redirect?: "manual" | "follow" | "error", method?: string, headers?: Record<string, string>, body?: string }) => Promise<{ status: number }>} FetchLike */

/**
 * Windows cannot spawn a `.cmd`/`.bat` directly (EINVAL); it must go through cmd.exe. This
 * matters for test fixtures and for users whose `tailscale` path is a batch shim.
 *
 * @param {string} bin
 * @returns {boolean}
 */
function isWindowsBatch(bin) {
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
}

/**
 * @param {string} bin
 * @param {string[]} args
 * @returns {{ cmd: string, argv: string[] }}
 */
function commandFor(bin, args) {
  if (!isWindowsBatch(bin)) return { cmd: bin, argv: args };
  // /d skips AutoRun, /s keeps the rest of the line intact, /c runs the batch file.
  return { cmd: process.env.ComSpec || "cmd.exe", argv: ["/d", "/s", "/c", bin, ...args] };
}

/**
 * Default exec: synchronous `tailscale` invocation (used for `status --json` and `serve off`).
 *
 * @param {string} bin
 * @param {string[]} args
 * @returns {ExecResult}
 */
export function defaultExec(bin, args) {
  const { cmd, argv } = commandFor(bin, args);
  return spawnSync(cmd, argv, { encoding: "utf8", windowsHide: true, timeout: 15000 });
}

/**
 * Default spawn: foreground child process.
 *
 * @param {string} bin
 * @param {string[]} args
 * @param {object} opts
 * @returns {import("node:child_process").ChildProcess}
 */
export function defaultSpawn(bin, args, opts) {
  const { cmd, argv } = commandFor(bin, args);
  return spawn(cmd, argv, { ...opts, windowsHide: true });
}

/** @param {unknown} e @returns {string} */
function errText(e) {
  if (e && typeof e === "object" && "code" in e && typeof e.code === "string") return e.code;
  return e instanceof Error ? e.message : String(e);
}

/** @param {ExecResult} res @returns {{ stdout: string, status: number | null }} */
function execOut(res) {
  if (typeof res === "string") return { stdout: res, status: null };
  return { stdout: typeof res.stdout === "string" ? res.stdout : "", status: res.status ?? null };
}

/**
 * Parse `tailscale status --json` stdout.
 *
 * @param {string} stdout
 * @returns {Record<string, unknown>}
 * @throws {ConfigError} When the output is not JSON.
 */
function parseStatus(stdout) {
  try {
    return /** @type {Record<string, unknown>} */ (JSON.parse(stdout));
  } catch (err) {
    throw new ConfigError("tailscale status --json did not return JSON", { cause: err });
  }
}

/**
 * @param {Record<string, unknown>} parsed
 * @returns {Record<string, unknown>} The validated Self object.
 * @throws {ConfigError} When the daemon is not running / not online.
 */
function selfOf(parsed) {
  const self = parsed.Self;
  if (typeof self !== "object" || self === null || Array.isArray(self)) {
    throw new ConfigError("tailscale is not running: no Self in `tailscale status --json`");
  }
  if (parsed.BackendState !== undefined && parsed.BackendState !== "Running") {
    throw new ConfigError(`tailscale is not running (BackendState=${String(parsed.BackendState)})`);
  }
  if (/** @type {Record<string, unknown>} */ (self).Online === false) {
    throw new ConfigError("tailscale is not online (Self.Online=false)");
  }
  return /** @type {Record<string, unknown>} */ (self);
}

/**
 * @param {Record<string, unknown>} parsed
 * @param {Record<string, unknown>} self
 * @returns {string} The DNS name without the trailing dot.
 * @throws {ConfigError} When MagicDNS or HTTPS certificates are off.
 */
function dnsNameOf(parsed, self) {
  const dns = self.DNSName;
  if (typeof dns !== "string" || dns === "") {
    throw new ConfigError("MagicDNS is off: Self.DNSName is missing in `tailscale status --json`");
  }
  const name = dns.replace(/\.$/, "");
  const certDomains = parsed.CertDomains;
  if (!Array.isArray(certDomains) || certDomains.length === 0) {
    throw new ConfigError(
      "HTTPS certificates are off: CertDomains is empty in `tailscale status --json`",
    );
  }
  const covered = certDomains.some(
    (d) => typeof d === "string" && (name === d || name.endsWith(`.${d}`)),
  );
  if (!covered) {
    throw new ConfigError(
      `HTTPS certificates are off for "${name}": no CertDomains entry covers the DNS name`,
    );
  }
  return name;
}

/**
 * Read this machine's tailscale DNS name from `tailscale status --json`.
 *
 * @param {object} [opts]
 * @param {string} [opts.bin] tailscale executable path (injectable for tests).
 * @param {ExecFn} [opts.exec] Exec implementation (injectable for tests).
 * @returns {Promise<string>} `Self.DNSName` without the trailing dot.
 * @throws {ConfigError} When the CLI fails, the daemon is not running, MagicDNS is off or
 *   HTTPS certificates are off (no `CertDomains` covering the DNS name).
 */
export async function tailscaleDnsName({ bin = "tailscale", exec = defaultExec } = {}) {
  let res;
  try {
    res = await exec(bin, ["status", "--json"]);
  } catch (err) {
    throw new ConfigError(`tailscale status --json failed to run (${bin}): ${errText(err)}`, {
      cause: err,
    });
  }
  const { stdout, status } = execOut(res);
  if (status !== null && status !== 0) {
    throw new ConfigError(
      `tailscale status --json exited with code ${status} (daemon not running?)`,
    );
  }
  const parsed = parseStatus(stdout);
  return dnsNameOf(parsed, selfOf(parsed));
}

/**
 * @typedef {object} ServeHandle
 * @property {import("node:child_process").ChildProcess} child The foreground `tailscale serve` child.
 * @property {number} servePort The mapped https port.
 * @property {() => Promise<void>} stop Kills the child and runs `tailscale serve --https=<servePort> off`; idempotent.
 */

/**
 * Start `tailscale serve --https=<servePort> http://127.0.0.1:<uiPort>` as a FOREGROUND child
 * (no `--bg`): the mapping lives exactly as long as this process.
 *
 * @param {object} opts
 * @param {string} [opts.bin] tailscale executable path.
 * @param {SpawnFn} [opts.spawn] Spawn implementation (injectable for tests).
 * @param {ExecFn} [opts.exec] Exec implementation used by `stop()` for the `off` command.
 * @param {number} opts.servePort Port to map (config `remote.servePort`).
 * @param {number} opts.uiPort Local UI port to forward to.
 * @returns {ServeHandle}
 */
export function startServe({
  bin = "tailscale",
  spawn: spawnFn = defaultSpawn,
  exec = defaultExec,
  servePort,
  uiPort,
}) {
  if (!Number.isInteger(servePort) || servePort < 1 || servePort > 65535) {
    throw new ConfigError(`startServe: servePort must be an integer in 1..65535, got ${servePort}`);
  }
  if (!Number.isInteger(uiPort) || uiPort < 1 || uiPort > 65535) {
    throw new ConfigError(`startServe: uiPort must be an integer in 1..65535, got ${uiPort}`);
  }
  const args = ["serve", `--https=${servePort}`, `http://127.0.0.1:${uiPort}`];
  const child = spawnFn(bin, args, { stdio: "ignore" });
  let stopped = false;
  return {
    child,
    servePort,
    async stop() {
      if (stopped) return;
      stopped = true;
      try {
        child.kill();
      } catch {
        // already gone; the `off` below still removes a stale mapping
      }
      try {
        await exec(bin, ["serve", `--https=${servePort}`, "off"]);
      } catch {
        // best effort: the foreground child dying also drops the mapping
      }
    },
  };
}

/**
 * @typedef {object} ProbeResult
 * @property {boolean} ok True when the URL answered with ANY HTTP status (403 without a
 *   cookie is the expected answer through the serve mapping).
 * @property {number} [status] HTTP status when ok.
 * @property {string} [error] Failure reason when !ok.
 */

/**
 * Probe a serve-mapped URL. Any HTTP response counts as "the mapping answers".
 *
 * @param {string} url
 * @param {FetchLike} [fetchImpl]
 * @returns {Promise<ProbeResult>}
 */
export async function probeServe(url, fetchImpl = globalThis.fetch) {
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(6000), redirect: "manual" });
    return { ok: true, status: res.status };
  } catch (err) {
    return { ok: false, error: errText(err) };
  }
}
