/**
 * Shared harness for supervisor tests: temp home, deterministic rng (so the minted secrets
 * are known constants), a spawn wrapper that RECORDS the supervisor's argv/env and the boot
 * lines written to child stdin, a logger sink, and the fake children fixtures.
 *
 * Not a test file (does not match *.test.mjs).
 */

import { spawn as realSpawn } from "node:child_process";
import { mkdtemp, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createLogger } from "../../src/logger.mjs";
import { createSupervisor } from "../../src/run/supervisor.mjs";

export const GATE_FAKE = fileURLToPath(
  new URL("../fixtures/children/gate-fake.mjs", import.meta.url),
);
export const UI_FAKE = fileURLToPath(new URL("../fixtures/children/ui-fake.mjs", import.meta.url));
export const GATE_STUB = fileURLToPath(new URL("./gate-stub-child.mjs", import.meta.url));
export const REAL_UI = fileURLToPath(new URL("../../src/ui/main.mjs", import.meta.url));
export const FAKE_TS = fileURLToPath(
  new URL(
    process.platform === "win32" ? "../fixtures/tailscale-fake.cmd" : "../fixtures/tailscale-fake",
    import.meta.url,
  ),
);
export const SITES_DIR = fileURLToPath(new URL("../../sites", import.meta.url));

/**
 * Deterministic rng: agentToken="00"*18, phoneToken="01"+"00"*23, pairKey="02"+"00"*17.
 * @returns {(n: number) => Buffer}
 */
export function testRng() {
  let i = 0;
  return (n) => {
    const b = Buffer.alloc(n);
    b[0] = i++;
    return b;
  };
}

/** The secrets minted by testRng (used to assert they never leak into argv/env/logs). */
export const SECRETS = {
  agentToken: "00".repeat(18),
  phoneToken: "01" + "00".repeat(23),
  pairKey: "02" + "00".repeat(17),
};

/**
 * @param {string} home
 * @param {Record<string, unknown>} [over]
 * @returns {import("../../src/config.mjs").Config}
 */
export function makeConfig(home, over = {}) {
  const ui = over.ui ?? {};
  const remote = over.remote ?? {};
  return /** @type {import("../../src/config.mjs").Config} */ ({
    home,
    engine: "camoufox",
    locale: "en",
    sitesDir: SITES_DIR,
    doneRedirect: null,
    ui: {
      port: 9341,
      hosts: [],
      pairWindowMin: 15,
      maxPairings: 1,
      pairFragment: null,
      ...ui,
    },
    gate: { port: 9340 },
    remote: { mode: "none", servePort: 8445, ...remote },
    unlockMin: 30,
    idleMin: 15,
    ttlMin: 30,
    agent: { input: true, unsafeCredentialAccess: false },
  });
}

/**
 * @typedef {object} HarnessOpts
 * @property {string} [home]
 * @property {string[]} [gateArgs] scenario flags for the fake gate child
 * @property {string[]} [uiArgs] scenario flags for the fake ui child
 * @property {Record<string, unknown>} [config] config overrides (ui/remote)
 * @property {number} [readyTimeoutMs]
 * @property {number} [shutdownWaitMs]
 * @property {number} [pairWindowMs]
 * @property {string} [gateMain] child entry override (a real UI test uses the stub gate)
 * @property {string} [uiMain] child entry override (a real UI test uses src/ui/main.mjs)
 * @property {(bin: string, args: string[]) => unknown} [execResult]
 * @property {import("../../src/run/tailscale.mjs").FetchLike} [fetch]
 * @property {import("../../src/run/stack-probe.mjs").ProbeDeps} [probeDeps]
 * @property {string[]} [siteIds]
 */

/**
 * @typedef {object} Harness
 * @property {string} home
 * @property {string} stateDir
 * @property {string} runDir
 * @property {string[]} logs
 * @property {string[]} printed
 * @property {Array<{ cmd: string, args: string[], env: NodeJS.ProcessEnv, stdio: string }>} spawnCalls
 * @property {string[]} stdinWrites
 * @property {Array<{ bin: string, args: string[] }>} execCalls
 * @property {string[]} signals
 * @property {{ run: () => Promise<import("../../src/run/supervisor.mjs").SupervisorResult>, signal: (s: string) => void }} sup
 * @property {Promise<import("../../src/run/supervisor.mjs").SupervisorResult>} result
 * @property {(pred: () => boolean, ms?: number) => Promise<boolean>} waitFor
 */

/** Late-bound opts for the recorders created inside makeHarness. @type {HarnessOpts} */
const optsRef = /** @type {HarnessOpts} */ ({});

/**
 * @param {import("node:test").TestContext} t
 * @param {HarnessOpts} [opts]
 * @returns {Promise<Harness>}
 */
export async function makeHarness(t, opts = {}) {
  const home = opts.home ?? (await mkdtemp(path.join(os.tmpdir(), "tapin-sup-")));
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "tapin-childstate-"));
  setChildStateEnv(t, stateDir);
  for (const k of Object.keys(optsRef)) delete optsRef[/** @type {keyof HarnessOpts} */ (k)];
  Object.assign(optsRef, opts);
  const rec = makeRecorders();
  const config = makeConfig(home, opts.config ?? {});
  const sup = createSupervisor({
    config,
    siteIds: opts.siteIds ?? ["example"],
    deps: makeDeps(rec),
  });
  const result = sup.run();
  // A failed assertion must not leave the supervisor (and its real child processes)
  // running: the test runner would then wait forever for the open pipes. This is
  // especially important on Windows, where child.kill() is a hard kill.
  t.after(async () => {
    sup.signal("SIGTERM");
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    await Promise.race([
      result.then(
        () => undefined,
        () => undefined,
      ),
      new Promise((resolve) => {
        timer = setTimeout(resolve, 5000);
        timer.unref();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
  });
  return {
    home,
    stateDir,
    runDir: path.join(home, "run"),
    ...rec,
    sup,
    result,
    waitFor: async (pred, ms = 5000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (pred()) return true;
        await new Promise((r) => setTimeout(r, 10));
      }
      return pred();
    },
  };
}

/**
 * @param {import("node:test").TestContext} t
 * @param {string} stateDir
 */
function setChildStateEnv(t, stateDir) {
  const prev = process.env.FAKE_CHILD_STATE;
  process.env.FAKE_CHILD_STATE = stateDir;
  t.after(() => {
    if (prev === undefined) delete process.env.FAKE_CHILD_STATE;
    else process.env.FAKE_CHILD_STATE = prev;
  });
}

/**
 * @typedef {object} Recorders
 * @property {string[]} logs
 * @property {string[]} printed
 * @property {Array<{ cmd: string, args: string[], env: NodeJS.ProcessEnv, stdio: string }>} spawnCalls
 * @property {string[]} stdinWrites
 * @property {Array<{ bin: string, args: string[] }>} execCalls
 * @property {string[]} signals
 * @property {import("../../src/logger.mjs").Logger} logger
 * @property {(cmd: string, args: string[], opts?: import("node:child_process").SpawnOptions) => import("node:child_process").ChildProcess} spawn
 * @property {(bin: string, args: string[]) => unknown} exec
 */

/** @returns {Recorders} */
function makeRecorders() {
  /** @type {string[]} */
  const logs = [];
  /** @type {string[]} */
  const printed = [];
  /** @type {Array<{ cmd: string, args: string[], env: NodeJS.ProcessEnv, stdio: string }>} */
  const spawnCalls = [];
  /** @type {string[]} */
  const stdinWrites = [];
  /** @type {Array<{ bin: string, args: string[] }>} */
  const execCalls = [];
  /** @type {string[]} */
  const signals = [];
  const logger = createLogger({ level: "debug", sink: (line) => logs.push(line) });
  const spawn = (
    /** @type {string} */ cmd,
    /** @type {string[]} */ args,
    /** @type {import("node:child_process").SpawnOptions} */ spawnOpts = {},
  ) => {
    spawnCalls.push({
      cmd,
      args: [...args],
      env: { ...spawnOpts.env },
      stdio: String(spawnOpts.stdio),
    });
    const extra = extraArgsFor(args);
    // Windows cannot spawn a .cmd fixture directly; go through cmd.exe like defaultSpawn.
    const isBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
    const child = isBatch
      ? realSpawn(
          process.env.ComSpec || "cmd.exe",
          ["/d", "/s", "/c", cmd, ...args, ...extra],
          spawnOpts,
        )
      : realSpawn(cmd, [...args, ...extra], spawnOpts);
    const stdin = child.stdin;
    if (stdin !== null) {
      // record the boot lines the supervisor writes (only children get piped stdin)
      const origWrite = /** @type {(chunk: unknown, ...rest: unknown[]) => boolean} */ (
        stdin.write.bind(stdin)
      );
      stdin.write = /** @type {typeof stdin.write} */ (
        (chunk, ...rest) => {
          stdinWrites.push(String(chunk));
          return origWrite(chunk, ...rest);
        }
      );
    }
    return child;
  };
  const exec = (/** @type {string} */ bin, /** @type {string[]} */ args) => {
    execCalls.push({ bin, args: [...args] });
    return optsRef.execResult ? optsRef.execResult(bin, args) : { stdout: "", status: 0 };
  };
  return { logs, printed, spawnCalls, stdinWrites, execCalls, signals, logger, spawn, exec };
}

/** @param {string[]} args @returns {string[]} */
function extraArgsFor(args) {
  if (args[0] === GATE_FAKE) return optsRef.gateArgs ?? [];
  if (args[0] === UI_FAKE) return optsRef.uiArgs ?? [];
  return [];
}

/**
 * @param {Recorders} rec
 * @returns {import("../../src/run/supervisor.mjs").SupervisorDeps}
 */
function makeDeps(rec) {
  return {
    rng: testRng(),
    spawn: /** @type {typeof realSpawn} */ (rec.spawn),
    exec: /** @type {import("../../src/run/tailscale.mjs").ExecFn} */ (rec.exec),
    logger: rec.logger,
    print: (line) => rec.printed.push(line),
    gateMain: optsRef.gateMain ?? GATE_FAKE,
    uiMain: optsRef.uiMain ?? UI_FAKE,
    tailscaleBin: FAKE_TS,
    fetch: optsRef.fetch,
    readyTimeoutMs: optsRef.readyTimeoutMs ?? 5000,
    closeTimeoutMs: 800,
    shutdownWaitMs: optsRef.shutdownWaitMs ?? 1500,
    pairPollMs: 20,
    pairWindowMs: optsRef.pairWindowMs ?? 60000,
    probeDeps: optsRef.probeDeps,
    signals: ["SIGINT", "SIGTERM", "SIGHUP"],
    onSignal: (sig) => rec.signals.push(sig),
    offSignal: () => {},
  };
}

/** @param {string} dir @returns {Promise<boolean>} */
export async function dirEmpty(dir) {
  return (await readdir(dir)).length === 0;
}

/** @param {string[]} haystack @param {string} needle @returns {boolean} */
export function anyContains(haystack, needle) {
  return haystack.some((line) => line.includes(needle));
}
