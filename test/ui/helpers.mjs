/**
 * Shared fixtures for the UI-server tests: an ephemeral-port UI instance, a fake page module and
 * a tiny `node:http` client (needed to control the Host header and the connection lifecycle).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createLogger } from "../../src/logger.mjs";
import { startUi } from "../../src/ui/index.mjs";
import { startStubGate } from "./stub-gate.mjs";

export { startStubGate } from "./stub-gate.mjs";

/** Fixed tokens/keys (hex, within the boot validator's 24-64 range). */
export const PHONE_TOKEN = "0123456789abcdef0123456789abcdef";
export const PAIR_KEY = "fedcba9876543210fedcba9876543210";
/** Public test passphrase for every vault created by these tests. */
export const PASSPHRASE = "Correct-Horse-Battery-Staple-9!";
/** Deterministic PRF material: passkey outputs are derived from this test key. */
export const PRF_KEY = Buffer.from("tapin test prf key, not a secret!", "utf8");
export const PRF_SALT = Buffer.from("tapin-test-prf-salt-0123456789ab", "utf8");

/** Fake page module; the real one is owned by task W1j. */
export const fakePage = {
  /**
   * @param {{ locale: string, siteLabels: Record<string, string>, doneRedirect: string | null, nonce: string }} options
   * @returns {string}
   */
  renderPage(options) {
    return (
      '<!doctype html><html><body data-nonce="' +
      options.nonce +
      '">' +
      options.locale +
      "|" +
      Object.keys(options.siteLabels).join(",") +
      "|" +
      String(options.doneRedirect) +
      "</body></html>"
    );
  },
  assets: new Map([
    ["/assets/page.js", { type: "text/javascript; charset=utf-8", body: "console.log(1);" }],
    ["/assets/page.css", { type: "text/css; charset=utf-8", body: "body{margin:0}" }],
  ]),
};

/**
 * @param {string} [prefix]
 * @returns {string}
 */
export function tempVaultDir(prefix = "tapin-ui-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * @param {Record<string, unknown>} [overrides]
 * @returns {Record<string, unknown>}
 */
export function makeConfig(overrides = {}) {
  const config = {
    home: "/tmp/tapin-test-home",
    engine: "camoufox",
    locale: "en",
    sitesDir: "/tmp/tapin-test-sites",
    doneRedirect: null,
    ui: { port: 0, hosts: [], pairWindowMin: 15, maxPairings: 1 },
    gate: { port: 9340 },
    remote: { mode: "none", servePort: 8445 },
    unlockMin: 30,
    idleMin: 15,
    ttlMin: 30,
    agent: { input: true, unsafeCredentialAccess: false },
  };
  const ui = { ...config.ui, .../** @type {Record<string, unknown>} */ (overrides.ui ?? {}) };
  const remote = {
    ...config.remote,
    .../** @type {Record<string, unknown>} */ (overrides.remote ?? {}),
  };
  return { ...config, ...overrides, ui, remote };
}

/**
 * @param {object} options
 * @param {number} options.gatePort
 * @param {string} options.vaultDir
 * @param {Record<string, unknown>} [options.config]
 * @param {string[]} [options.uiHosts]
 * @param {Record<string, string>} [options.siteLabels]
 * @returns {Record<string, unknown>}
 */
export function makeBoot(options) {
  return {
    role: "ui",
    config: makeConfig(options.config),
    secrets: { phoneToken: PHONE_TOKEN, pairKey: PAIR_KEY },
    gatePort: options.gatePort,
    vaultDir: options.vaultDir,
    uiHosts: options.uiHosts ?? ["127.0.0.1"],
    siteLabels: options.siteLabels ?? { alpha: "Alpha", beta: "Beta" },
  };
}

/**
 * @param {number} [start]
 * @returns {{ now: () => number, advance: (ms: number) => void, set: (value: number) => void }}
 */
export function makeClock(start = Date.UTC(2026, 0, 2, 3, 4, 5)) {
  let t = start;
  return {
    now: () => t,
    advance(ms) {
      t += ms;
    },
    set(value) {
      t = value;
    },
  };
}

/**
 * @typedef {object} UiFixture
 * @property {number} port
 * @property {import("../../src/ui/index.mjs").UiHandle} ui
 * @property {import("./stub-gate.mjs").StubGate} gate
 * @property {string} vaultDir
 * @property {Record<string, unknown>} boot
 * @property {string[]} logs
 * @property {{ now: () => number, advance: (ms: number) => void, set: (value: number) => void }} clock
 * @property {number[]} sleepCalls
 * @property {() => Promise<void>} close
 */

/**
 * Start a UI instance on an ephemeral port with the stub gate and real vault code.
 *
 * @param {object} [options]
 * @param {Record<string, unknown>} [options.config]
 * @param {string[]} [options.uiHosts]
 * @param {Record<string, string>} [options.siteLabels]
 * @param {import("../../src/ui/server.mjs").PageModule} [options.page]
 * @param {string} [options.vaultDir]
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @param {boolean} [options.captureLogs]
 * @param {(count: number) => void} [options.onPaired]
 * @param {{ socketTimeoutMs?: number, maxConnections?: number }} [options.limits]
 * @returns {Promise<UiFixture>}
 */
export async function startTestUi(options = {}) {
  const gate = await startStubGate();
  const vaultDir = options.vaultDir ?? tempVaultDir();
  /** @type {string[]} */
  const logs = [];
  const clock = makeClock();
  /** @type {number[]} */
  const sleepCalls = [];
  const logger = createLogger({
    level: "debug",
    sink: (line) => {
      if (options.captureLogs !== false) logs.push(line);
    },
    now: clock.now,
  });
  const boot = makeBoot({
    gatePort: gate.port,
    vaultDir,
    config: options.config,
    uiHosts: options.uiHosts,
    siteLabels: options.siteLabels,
  });
  const ui = await startUi(boot, {
    logger,
    now: clock.now,
    sleep:
      options.sleep ??
      (async (ms) => {
        sleepCalls.push(ms);
      }),
    page: options.page ?? fakePage,
    port: 0,
    onPaired: options.onPaired,
    limits: options.limits,
  });
  return {
    port: ui.port,
    ui,
    gate,
    vaultDir,
    boot,
    logs,
    clock,
    sleepCalls,
    async close() {
      await ui.close("test");
      await gate.close();
      fs.rmSync(vaultDir, { recursive: true, force: true });
    },
  };
}

/**
 * @typedef {object} ClientResponse
 * @property {number} status
 * @property {Record<string, string | string[] | undefined>} headers
 * @property {string} body
 */

/**
 * One HTTP request over a fresh connection (Host header controllable).
 *
 * @param {number} port
 * @param {string} requestPath
 * @param {object} [options]
 * @param {string} [options.method]
 * @param {Record<string, string>} [options.headers]
 * @param {string | Buffer} [options.body]
 * @param {string} [options.host] Host header override
 * @param {boolean} [options.chunked] Omit Content-Length so Node uses chunked encoding
 * @returns {Promise<ClientResponse>}
 */
export function request(port, requestPath, options = {}) {
  return new Promise((resolve, reject) => {
    const method = options.method ?? "GET";
    /** @type {Record<string, string>} */
    const headers = { ...(options.headers ?? {}) };
    headers.host = options.host === undefined ? `127.0.0.1:${port}` : options.host;
    if (options.body !== undefined) {
      if (headers["content-type"] === undefined) headers["content-type"] = "application/json";
      if (!options.chunked) {
        headers["content-length"] = String(Buffer.byteLength(options.body));
      }
    }
    const req = http.request(
      { host: "127.0.0.1", port, path: requestPath, method, headers, agent: false },
      (res) => {
        /** @type {Buffer[]} */
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

/**
 * First `Set-Cookie` header value (Node always returns an array).
 *
 * @param {ClientResponse} response
 * @returns {string}
 */
export function setCookieHeaderOf(response) {
  const setCookie = response.headers["set-cookie"];
  const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  return first ?? "";
}

/**
 * @param {ClientResponse} response
 * @returns {string} `s=...` cookie pair or "".
 */
export function sessionCookieOf(response) {
  const first = setCookieHeaderOf(response);
  if (!first) return "";
  return first.split(";")[0];
}

/**
 * Pair and return the cookie pair.
 *
 * @param {number} port
 * @param {string} [key]
 * @param {string} [host]
 * @returns {Promise<string>}
 */
export async function pair(port, key = PAIR_KEY, host) {
  const response = await request(port, `/?k=${encodeURIComponent(key)}`, { host });
  return sessionCookieOf(response);
}

/**
 * @param {number} port
 * @param {string} cookie
 * @param {string} route
 * @param {unknown} body
 * @param {object} [options]
 * @param {string} [options.origin]
 * @param {string} [options.contentType]
 * @param {string} [options.host]
 * @returns {Promise<ClientResponse>}
 */
export function post(port, cookie, route, body, options = {}) {
  const host = options.host ?? `127.0.0.1:${port}`;
  return request(port, `/${route}`, {
    method: "POST",
    host,
    headers: {
      cookie,
      origin: options.origin ?? `http://${host}`,
      "content-type": options.contentType ?? "application/json",
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/**
 * @param {number} port
 * @param {string} cookie
 * @param {string} route
 * @param {object} [options]
 * @returns {Promise<ClientResponse>}
 */
export function get(port, cookie, route, options = {}) {
  return request(port, route ? `/${route}` : "/", {
    headers: cookie ? { cookie } : {},
    ...options,
  });
}

/**
 * @param {ClientResponse} response
 * @returns {Record<string, unknown>}
 */
export function json(response) {
  return JSON.parse(response.body);
}

/**
 * Deterministic PRF output derived from the test key.
 *
 * @param {string} [label]
 * @returns {Buffer}
 */
export function prfOutput(label = "default") {
  return crypto.createHmac("sha256", PRF_KEY).update(label).digest();
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
export function realSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
