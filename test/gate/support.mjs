/**
 * Test support for the gate suite: deterministic clock, temp dirs, boot/config builders,
 * a scripted page for `session.page` helpers, and an HTTP client.
 *
 * This file is not a test file (no `.test.mjs` suffix); it is shared by the gate tests.
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createFakeEngine } from "../../src/gate/engine/index.mjs";
import { startGate } from "../../src/gate/index.mjs";
import { createLogger } from "../../src/logger.mjs";

/** Directory of the shared site fixtures (alpha + beta). */
export const SITES_DIR = fileURLToPath(new URL("../fixtures/sites/ok", import.meta.url));
/** Directory of the committed vault fixtures. */
export const VAULT_FIXTURES = fileURLToPath(new URL("../fixtures/vault", import.meta.url));
/** Passphrase of the committed `profile.vault` fixture. */
export const PASSPHRASE = "correct horse battery staple tapin-test";
/** Distinct, valid test tokens. */
export const TOKENS = Object.freeze({
  agentToken: "a1".repeat(24),
  phoneToken: "b2".repeat(24),
});

/**
 * Deterministic scheduler: `advance(ms)` moves the clock and fires due callbacks in order.
 */
export class FakeScheduler {
  /** @param {number} [start] */
  constructor(start = 1_700_000_000_000) {
    this.t = start;
    this.next = 0;
    /** @type {Map<number, { at: number, fn: () => void }>} */
    this.timers = new Map();
  }

  /** @returns {number} */
  now() {
    return this.t;
  }

  /**
   * @param {() => void} callback
   * @param {number} delayMs
   * @returns {number}
   */
  setTimeout(callback, delayMs) {
    const id = ++this.next;
    this.timers.set(id, { at: this.t + delayMs, fn: callback });
    return id;
  }

  /** @param {unknown} handle */
  clearTimeout(handle) {
    this.timers.delete(Number(handle));
  }

  /** @param {number} ms */
  advance(ms) {
    const target = this.t + ms;
    for (;;) {
      /** @type {{ id: number, at: number, fn: () => void } | null} */
      let best = null;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && (best === null || timer.at < best.at)) {
          best = { id, at: timer.at, fn: timer.fn };
        }
      }
      if (best === null) break;
      this.timers.delete(best.id);
      this.t = Math.max(this.t, best.at);
      best.fn();
    }
    this.t = target;
  }

  /** @returns {number} */
  pending() {
    return this.timers.size;
  }
}

/** @returns {string} */
export function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tapin-gate-"));
}

/**
 * @param {string} dir
 * @returns {void}
 */
export function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * @param {Record<string, unknown>} target
 * @param {Record<string, unknown>} source
 * @returns {Record<string, unknown>}
 */
function merge(target, source) {
  for (const [key, value] of Object.entries(source)) {
    if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      target[key] !== null &&
      typeof target[key] === "object" &&
      !Array.isArray(target[key])
    ) {
      merge(
        /** @type {Record<string, unknown>} */ (target[key]),
        /** @type {Record<string, unknown>} */ (value),
      );
    } else {
      target[key] = value;
    }
  }
  return target;
}

/**
 * @param {Record<string, unknown>} [overrides]
 * @returns {Record<string, unknown>}
 */
export function makeConfig(overrides = {}) {
  return merge(
    {
      home: "/tmp/tapin-gate-test",
      engine: "camoufox",
      locale: "en",
      sitesDir: SITES_DIR,
      doneRedirect: null,
      ui: { port: 9341, hosts: [], pairWindowMin: 15, maxPairings: 1 },
      gate: { port: 0 },
      remote: { mode: "none", servePort: 8445 },
      unlockMin: 10,
      idleMin: 10,
      ttlMin: 10,
      agent: { input: true, unsafeCredentialAccess: false },
    },
    overrides,
  );
}

/**
 * @typedef {object} GateFixture
 * @property {string} home
 * @property {string} vaultDir
 * @property {Record<string, unknown>} config
 * @property {Record<string, unknown>} boot
 * @property {{ agentToken: string, phoneToken: string }} tokens
 */

/**
 * @param {object} [options]
 * @param {Record<string, unknown>} [options.config] Deep config overrides.
 * @param {string[]} [options.sites]
 * @param {string} [options.startSite]
 * @param {boolean} [options.copyVault]
 * @param {{ agentToken: string, phoneToken: string }} [options.tokens]
 * @returns {GateFixture}
 */
export function createFixture(options = {}) {
  const home = tempDir();
  const vaultDir = path.join(home, "vault");
  fs.mkdirSync(vaultDir, { recursive: true });
  const config = makeConfig(merge({ home }, options.config ?? {}));
  if (options.copyVault !== false) {
    fs.copyFileSync(
      path.join(VAULT_FIXTURES, "profile.vault"),
      path.join(vaultDir, "profile.vault"),
    );
  }
  return {
    home,
    vaultDir,
    config,
    boot: {
      role: "gate",
      config,
      secrets: options.tokens ?? TOKENS,
      sites: options.sites ?? ["alpha", "beta"],
      startSite: options.startSite ?? "alpha",
      vaultDir,
      outDir: path.join(home, "out"),
    },
    tokens: options.tokens ?? TOKENS,
  };
}

export { createScriptedPage } from "./scripted-page.mjs";

/**
 * Attach a scripted page to every session the fake engine creates.
 *
 * @param {import("../../src/gate/engine/fake.mjs").FakeEngine} engine
 * @param {Record<string, unknown>} page
 * @returns {typeof engine}
 */
export function withPage(engine, page) {
  const launch = engine.launch.bind(engine);
  engine.launch = async (options) => {
    const session = await launch(options);
    Object.assign(session, { page });
    return session;
  };
  return engine;
}

/**
 * @param {import("node:test").TestContext} t
 * @param {object} [options]
 * @param {Record<string, unknown>} [options.config]
 * @param {string[]} [options.sites]
 * @param {string} [options.startSite]
 * @param {boolean} [options.copyVault]
 * @param {FakeScheduler} [options.scheduler]
 * @param {Record<string, unknown>} [options.page]
 * @param {Record<string, { title?: string, text?: string, requests?: Array<Partial<import("../../src/gate/engine/types.mjs").RequestInfo> & { url: string }> }>} [options.pages] Fake engine pages.
 * @param {boolean} [options.unsafe] Enable unsafeCredentialAccess.
 * @param {boolean} [options.input] Enable agent.input.
 * @param {(line: string) => void} [options.onLog]
 * @param {(reason: string) => void} [options.onStopped]
 * @param {number} [options.shutdownTimeoutMs]
 * @param {number} [options.connectionTimeoutMs]
 * @returns {Promise<{ gate: import("../../src/gate/index.mjs").GateHandle, fixture: GateFixture, engine: import("../../src/gate/engine/fake.mjs").FakeEngine, scheduler: FakeScheduler, logs: string[] }>}
 */
export async function startTestGate(t, options = {}) {
  const fixture = createFixture({
    ...options,
    config: {
      ...(options.config ?? {}),
      agent: {
        input: options.input ?? true,
        unsafeCredentialAccess: options.unsafe ?? false,
        .../** @type {Record<string, unknown>} */ (options.config?.agent ?? {}),
      },
    },
  });
  t.after(() => removeDir(fixture.home));
  const scheduler = options.scheduler ?? new FakeScheduler();
  const logs = /** @type {string[]} */ ([]);
  const logger = createLogger({
    level: "debug",
    sink: (line) => {
      logs.push(line);
      options.onLog?.(line);
    },
  });
  const engine = createFakeEngine({ pages: options.pages });
  if (options.page) withPage(engine, options.page);
  const gate = await startGate(fixture.boot, {
    engine,
    logger,
    scheduler,
    now: () => scheduler.now(),
    onStopped: options.onStopped,
    shutdownTimeoutMs: options.shutdownTimeoutMs,
    connectionTimeoutMs: options.connectionTimeoutMs,
  });
  t.after(async () => {
    await gate.close("test cleanup").catch(() => {});
  });
  return { gate, fixture, engine, scheduler, logs };
}

/**
 * @typedef {object} HttpResult
 * @property {number} status
 * @property {import("node:http").IncomingHttpHeaders} headers
 * @property {Buffer} body
 * @property {string} text
 * @property {() => unknown} json
 */

/**
 * @param {number} port
 * @param {string} path
 * @param {object} [options]
 * @param {string} [options.method]
 * @param {unknown} [options.body]
 * @param {Record<string, string>} [options.headers]
 * @returns {Promise<HttpResult>}
 */
export function request(port, path, options = {}) {
  const payload =
    options.body === undefined
      ? null
      : Buffer.from(
          typeof options.body === "string" ? options.body : JSON.stringify(options.body),
          "utf8",
        );
  const method = options.method ?? (payload ? "POST" : "GET");
  const headers = {
    ...(payload
      ? { "content-type": "application/json", "content-length": String(payload.length) }
      : {}),
    ...(options.headers ?? {}),
  };
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      const chunks = /** @type {Buffer[]} */ ([]);
      res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      res.on("end", () => {
        const body = Buffer.concat(chunks);
        const text = body.toString("utf8");
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body,
          text,
          json: () => JSON.parse(text),
        });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * @param {number} port
 * @param {string} token
 * @param {string} route
 * @param {object} [options]
 * @returns {Promise<HttpResult>}
 */
export function call(port, token, route, options = {}) {
  return request(port, `/${token}/${route}`, options);
}

/**
 * Pair and unlock a gate with the committed fixture vault.
 *
 * @param {import("../../src/gate/index.mjs").GateHandle} gate
 * @param {{ agentToken: string, phoneToken: string }} tokens
 * @param {Record<string, unknown>} [body]
 * @returns {Promise<void>}
 */
export async function unlockFixture(gate, tokens, body = {}) {
  const pair = await call(gate.port, tokens.phoneToken, "pair", { body: {} });
  if (pair.status !== 200) throw new Error(`pair failed: ${pair.text}`);
  const unlock = await call(gate.port, tokens.phoneToken, "unlock", {
    body: { passphrase: PASSPHRASE, ...body },
  });
  if (unlock.status !== 200) throw new Error(`unlock failed: ${unlock.text}`);
}

/**
 * Press Done and wait for the response.
 *
 * @param {import("../../src/gate/index.mjs").GateHandle} gate
 * @param {{ agentToken: string, phoneToken: string }} tokens
 * @returns {Promise<void>}
 */
export async function done(gate, tokens) {
  const result = await call(gate.port, tokens.phoneToken, "done", { body: {} });
  if (result.status !== 200) throw new Error(`done failed: ${result.text}`);
}
