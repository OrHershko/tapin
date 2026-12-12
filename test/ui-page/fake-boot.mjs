/**
 * Boot harness for the phone page client script: install a fake DOM on globalThis and
 * import `src/ui/page/client/page.js` fresh (cache-busted query) so its top-level init
 * runs against the fake document with a fake fetch. No new dependencies.
 *
 * The fake DOM itself lives in `./fake-dom.mjs`.
 */

import { webcrypto } from "node:crypto";
import fs from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { parseHtml } from "./fake-dom.mjs";

export { FakeElement, FakeDocument } from "./fake-dom.mjs";

/**
 * @typedef {object} FakeResponse
 * @property {boolean} ok
 * @property {number} status
 * @property {{ get: (name: string) => string | null }} headers
 * @property {() => Promise<unknown>} json
 * @property {() => Promise<Blob>} blob
 */

/**
 * @typedef {object} FetchCall
 * @property {string} path
 * @property {{ method?: string, headers?: Record<string, string>, body?: string }} [init]
 */

/**
 * @typedef {object} BootOptions
 * @property {string} html rendered page HTML
 * @property {Record<string, unknown | ((call: FetchCall) => unknown)>} routes fake fetch routes by path
 * @property {boolean} [credentials] whether navigator.credentials exists
 * @property {string} [hostname] location.hostname
 * @property {string} [prfBase64] PRF output the fake authenticator returns
 */

/**
 * @typedef {object} BootResult
 * @property {import("./fake-dom.mjs").FakeDocument} document
 * @property {Record<string, unknown>} window the fake window (timers, navigator, ...)
 * @property {FetchCall[]} calls recorded fetch calls
 * @property {{ hostname: string, hash: string, pathname: string, search: string, href: string }} location
 * @property {() => Promise<void>} settle flush microtasks/macrotasks
 * @property {() => void} flushTimers run pending setTimeout callbacks once
 * @property {(id: string) => import("./fake-dom.mjs").FakeElement} el get element by id (throws when missing)
 */

/**
 * Build the fake fetch: record every call, answer from the route table.
 *
 * @param {BootOptions["routes"]} routes
 * @param {FetchCall[]} calls
 * @returns {(path: string, init?: FetchCall["init"]) => Promise<FakeResponse>}
 */
function makeFetch(routes, calls) {
  return async (path, init) => {
    const clean = String(path).split("?")[0];
    calls.push({ path: clean, init });
    const route = Object.keys(routes).find((r) => clean === r || clean.startsWith(r + "/"));
    const value = route === undefined ? undefined : routes[route];
    const body = await (typeof value === "function" ? value({ path: clean, init }) : value);
    if (body === undefined) return resp(404, { error: "route" });
    if (body instanceof Error) throw body;
    const status = /** @type {{ status?: number }} */ (body).status ?? 200;
    return resp(status, /** @type {Record<string, unknown>} */ (body).body ?? body);
  };
}

/**
 * @param {number} status
 * @param {unknown} payload
 * @returns {FakeResponse}
 */
function resp(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) =>
        name === "x-vw"
          ? "430"
          : name === "x-vh"
            ? "860"
            : name === "content-type"
              ? "application/json"
              : null,
    },
    json: async () => payload,
    blob: async () => new Blob(["jpeg"]),
  };
}

/**
 * @param {BootOptions} opts
 * @param {FetchCall[]} calls
 * @param {{ pending: { cb: () => void, ms: number }[], intervals: (() => void)[] }} timers
 * @param {{ hostname: string, hash: string, pathname: string, search: string, href: string }} location
 * @returns {Record<string, unknown>} the fake window
 */
function makeWindow(opts, calls, timers, location) {
  const prf = opts.prfBase64 ? Uint8Array.from(atob(opts.prfBase64), (c) => c.charCodeAt(0)) : null;
  const fakeCred = {
    get: async () => ({
      rawId: new Uint8Array([1, 2, 3, 4]).buffer,
      response: { signCount: 7 },
      getClientExtensionResults: () => ({ prf: { results: { first: prf ? prf.buffer : null } } }),
    }),
    create: async () => ({
      rawId: new Uint8Array([9, 8, 7, 6]).buffer,
      getClientExtensionResults: () => ({ prf: { results: { first: prf ? prf.buffer : null } } }),
    }),
  };
  const nav = opts.credentials
    ? { credentials: fakeCred, clipboard: { writeText: async () => {} } }
    : { clipboard: { writeText: async () => {} } };
  return {
    fetch: makeFetch(opts.routes, calls),
    setTimeout: (/** @type {() => void} */ cb, /** @type {number} */ ms) => {
      timers.pending.push({ cb, ms });
      return timers.pending.length;
    },
    setInterval: (/** @type {() => void} */ cb) => {
      timers.intervals.push(cb);
      return timers.intervals.length;
    },
    clearTimeout: () => {},
    addEventListener: () => {},
    navigator: nav,
    crypto: webcrypto,
    URL: globalThis.URL,
    visualViewport: undefined,
    location,
  };
}

const CLIENT_PATH = fileURLToPath(new URL("../../src/ui/page/client/page.js", import.meta.url));

// One compiled script for every boot: all runs share the same filename, so V8 coverage
// merges them into a single row for src/ui/page/client/page.js.
/** @type {vm.Script | null} */
let clientScript = null;

/**
 * @returns {vm.Script} the compiled client script
 */
function getClientScript() {
  if (!clientScript) {
    clientScript = new vm.Script(fs.readFileSync(CLIENT_PATH, "utf8"), { filename: CLIENT_PATH });
  }
  return clientScript;
}

/**
 * Install the fake DOM on globalThis and import the client script fresh (cache-busted).
 *
 * @param {BootOptions} opts
 * @returns {Promise<BootResult>}
 */
export async function bootPage(opts) {
  const document = parseHtml(opts.html);
  /** @type {FetchCall[]} */
  const calls = [];
  const timers = { pending: [], intervals: [] };
  const location = {
    hostname: opts.hostname ?? "phone.example",
    hash: "",
    pathname: "/",
    search: "",
    href: "",
  };
  const fakeWindow = makeWindow(opts, calls, timers, location);
  document.defaultView = /** @type {Window & typeof globalThis} */ (
    /** @type {unknown} */ (fakeWindow)
  );
  // Run the served script in a fresh context whose globals are the fakes. The page only
  // touches document/location plus the standard builtins it gets from the window handle,
  // so the sandbox stays tiny.
  const sandbox = {
    document,
    location,
    btoa: globalThis.btoa,
    atob: globalThis.atob,
    TextEncoder: globalThis.TextEncoder,
  };
  const context = vm.createContext(sandbox);
  getClientScript().runInContext(context);
  const settle = async () => {
    for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
  };
  await settle();
  return {
    document,
    window: fakeWindow,
    calls,
    location,
    settle,
    flushTimers: () => {
      /** @type {{ cb: () => void, ms: number }[]} */
      const run = timers.pending.splice(0);
      for (const t of run) t.cb();
    },
    el: (id) => {
      const el = document.getElementById(id);
      if (!el) throw new Error("missing #" + id);
      return el;
    },
  };
}
