/**
 * Shared shapes for the run layer (supervisor, children, shutdown). Pure typedefs, no code.
 */

/** @typedef {import("../config.mjs").Config} Config */
/** @typedef {import("../sites/registry.mjs").Registry} Registry */
/** @typedef {import("../logger.mjs").Logger} Logger */
/** @typedef {import("./tokens.mjs").Secrets} Secrets */
/** @typedef {import("./children.mjs").ChildRec} ChildRec */
/**
 * Injected dependencies (all optional; defaults are the real implementations).
 *
 * @typedef {object} SupervisorDeps
 * @property {import("./tokens.mjs").Rng} [rng] Randomness (default crypto.randomBytes).
 * @property {typeof import("node:child_process").spawn} [spawn] Child spawn (injectable in tests).
 * @property {import("./tailscale.mjs").ExecFn} [exec] tailscale exec.
 * @property {import("./tailscale.mjs").FetchLike} [fetch] fetch (close POST, serve probe).
 * @property {() => number} [now] Clock ms (default Date.now).
 * @property {(ms: number) => Promise<void>} [sleep] Sleep (default setTimeout).
 * @property {Logger} [logger] Logger.
 * @property {(line: string) => void} [print] READY-line sink (CLI: stdout).
 * @property {number} [readyTimeoutMs] Ready timeout per child (default 20000).
 * @property {number} [closeTimeoutMs] Close POST timeout (default 2500).
 * @property {number} [shutdownWaitMs] Wait before kill (default 10000).
 * @property {number} [pairPollMs] Pair-window poll (default 250).
 * @property {number} [pairWindowMs] Pair window (default ui.pairWindowMin min).
 * @property {string} [tailscaleBin] tailscale bin (default "tailscale").
 * @property {string} [gateMain] Gate entry (default ../gate/main.mjs).
 * @property {string} [uiMain] UI entry (default ../ui/main.mjs).
 * @property {Registry} [registry] Site registry.
 * @property {string[]} [signals] Signals (default SIGINT/SIGTERM/SIGHUP + SIGBREAK win32).
 * @property {(sig: string, fn: () => void) => void} [onSignal] Signal on (default process.on).
 * @property {(sig: string, fn: () => void) => void} [offSignal] Signal off (default removeListener).
 * @property {import("./stack-probe.mjs").ProbeDeps} [probeDeps] Stack liveness probe injection (tests).
 */

/**
 * Result of run().
 *
 * @typedef {object} SupervisorResult
 * @property {number} code Exit code: 0 clean stop (signal / pair window), 1 child or boot failure.
 * @property {string} reason Why the stack stopped.
 * @property {string | null} pairLinkFile Path of the pair-link file while running (null when never written).
 * @property {Error} [error] The boot error when code is 1 during startup.
 */

/**
 * @typedef {object} State
 * @property {Map<string, ChildRec>} children Live children by role name.
 * @property {boolean} stopping True once stop-all started (coalesces concurrent triggers).
 * @property {Promise<void> | null} stopPromise The single in-flight stop.
 * @property {string} stopReason Why the stack is stopping.
 * @property {number} exitCode Exit code decided by the trigger.
 * @property {boolean} paired True once the UI child reported a pairing.
 * @property {number} gatePort Gate port from its ready event (0 before).
 * @property {number} uiPort UI port from its ready event (0 before).
 * @property {import("./tailscale.mjs").ServeHandle | null} serve The tailscale serve handle.
 * @property {string | null} dns Tailscale DNS name (tailscale-serve mode only).
 * @property {Secrets | null} secrets Minted secrets (null before preflight).
 * @property {number} startedAt now() at run start (pair-window clock).
 * @property {string | null} pairLinkFile Pair-link file path while running.
 * @property {string} instanceId Per-run random 16-byte hex id (stack.json identity).
 * @property {number | null} lockFd Open `<home>/run/stack.lock` fd (null before/after).
 * @property {Map<string, () => void>} signalFns Registered signal handlers.
 */

/**
 * Normalized context: resolved deps + paths + state.
 *
 * @typedef {object} Ctx
 * @property {Config} config
 * @property {readonly string[]} siteIds
 * @property {Logger} logger
 * @property {() => number} now
 * @property {(ms: number) => Promise<void>} sleep
 * @property {import("./tailscale.mjs").FetchLike} fetch
 * @property {typeof import("node:child_process").spawn} spawn
 * @property {import("./tailscale.mjs").ExecFn} exec
 * @property {import("./tokens.mjs").Rng} rng
 * @property {(line: string) => void} print
 * @property {number} readyTimeoutMs
 * @property {number} closeTimeoutMs
 * @property {number} shutdownWaitMs
 * @property {number} pairPollMs
 * @property {number} pairWindowMs
 * @property {string} gateMain
 * @property {string} uiMain
 * @property {string} tailscaleBin
 * @property {string} runDir
 * @property {string} vaultDir
 * @property {string} agentTokenFile
 * @property {import("./stack-probe.mjs").ProbeDeps} probeDeps Liveness-probe injection.
 * @property {string[]} signals
 * @property {(sig: string, fn: () => void) => void} onSignal
 * @property {(sig: string, fn: () => void) => void} offSignal
 * @property {(reason: string, code?: number) => Promise<void>} onStop Stop-all hook (set by the supervisor).
 * @property {Registry} [registry] Injected site registry (default loadSitesDir(config.sitesDir)).
 * @property {State} state
 */

export {};
