/**
 * Deterministic in-memory engine for gate tests (PLAN §5.3).
 *
 * Invariants this module protects:
 * - no test ever needs a real browser or the network;
 * - every session enforces the same `evaluateNavigation` policy as the real engines, so
 *   gate tests cannot accidentally rely on an unguarded fake;
 * - every method call is recorded, and request capture receives metadata only (names and
 *   keys), never header or body values.
 */

import { GuardError } from "../../errors.mjs";
import { createGuardPolicy, evaluateNavigation } from "../guard.mjs";
import { toRequestInfo } from "./types.mjs";

/** @typedef {{ method: string, args: unknown[] }} FakeCall */
/** @typedef {import("./types.mjs").Cookie} Cookie */
/** @typedef {import("./types.mjs").Fingerprint} Fingerprint */
/** @typedef {import("../guard.mjs").GuardPolicy} GuardPolicy */
/** @typedef {import("./types.mjs").LaunchOptions} LaunchOptions */
/** @typedef {import("./types.mjs").RequestInfo} RequestInfo */
/** @typedef {import("./types.mjs").StorageState} StorageState */

/**
 * A scripted request may use the raw URL: the fake passes it through `toRequestInfo`, the
 * same helper the real engines use, so a query string can never reach the reqlog verbatim.
 *
 * @typedef {Partial<RequestInfo> & { url: string }} ScriptedRequest
 */

/**
 * @typedef {object} FakePage
 * @property {string} [title]
 * @property {string} [text]
 * @property {ScriptedRequest[]} [requests] Emitted when the page is navigated to.
 */

/**
 * @typedef {object} FakeEngineOptions
 * @property {Record<string, FakePage>} [pages] Map of URL to scripted page.
 * @property {GuardPolicy} [policy] Default guard when `launch` does not pass one.
 * @property {Fingerprint | null} [fingerprint]
 * @property {StorageState} [storageState]
 * @property {Cookie[]} [cookies]
 * @property {FakeCall[]} [calls] Optional pre-existing call log.
 */

/** Minimal JFIF-shaped JPEG, stable across runs. */
const FAKE_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

/** @param {string} url @returns {string} */
function normaliseUrl(url) {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.href;
  } catch {
    return url;
  }
}

/** @param {FakePage} page @returns {FakePage} */
function clonePage(page) {
  return {
    title: page.title ?? "",
    text: page.text ?? "",
    requests: (page.requests ?? []).map((request) => ({
      ...request,
      queryKeys: [...(request.queryKeys ?? [])],
      headerNames: [...(request.headerNames ?? [])],
      bodyKeys: request.bodyKeys ? [...request.bodyKeys] : null,
    })),
  };
}

/**
 * @param {string[] | null | undefined} keys
 * @returns {string | null}
 */
function postDataFor(keys) {
  if (!keys) return null;
  if (keys.length === 1) {
    if (keys[0] === "(array)") return "[]";
    if (keys[0] === "(primitive)") return "1";
    if (keys[0] === "(non-json)") return "not json";
  }
  return JSON.stringify(Object.fromEntries(keys.map((key) => [key, ""])));
}

/**
 * Present a scripted request through the `RawRequest` surface so `toRequestInfo` strips the
 * query values and derives `queryKeys` exactly like the real browser adapters.
 *
 * @param {ScriptedRequest} request
 * @returns {import("./types.mjs").RawRequest}
 */
function rawRequest(request) {
  const headers = Object.fromEntries((request.headerNames ?? []).map((name) => [name, ""]));
  return {
    url: () => request.url,
    isNavigationRequest: () => request.resourceType === "document",
    frame: () => ({ parentFrame: () => null, url: () => request.url }),
    method: () => request.method ?? "GET",
    resourceType: () => request.resourceType ?? "other",
    headers: () => headers,
    postData: () => postDataFor(request.bodyKeys),
  };
}

/** @param {{ name: string, value: string }[]} entries @returns {{ name: string, value: string }[]} */
function cloneStorageEntries(entries) {
  return entries.map((entry) => ({ name: entry.name, value: entry.value }));
}

/**
 * @param {StorageState} [state]
 * @returns {StorageState}
 */
function cloneStorageState(state) {
  return {
    cookies: (state?.cookies ?? []).map((cookie) => ({ ...cookie })),
    origins: (state?.origins ?? []).map((origin) => ({
      origin: origin.origin,
      localStorage: cloneStorageEntries(origin.localStorage ?? []),
    })),
  };
}

/** Test-only engine that records every call. */
export class FakeEngine {
  /**
   * @param {FakeEngineOptions} [options]
   */
  constructor(options = {}) {
    this.name = "fake";
    this.options = options;
    /** @type {FakeCall[]} */
    this.calls = options.calls ?? [];
    /** @type {Map<string, FakePage>} */
    this.pages = new Map(
      Object.entries(options.pages ?? {}).map(([url, page]) => [
        normaliseUrl(url),
        clonePage(page),
      ]),
    );
    /** @type {FakeSession | null} */
    this.lastSession = null;
  }

  /**
   * @param {LaunchOptions} options
   * @returns {Promise<FakeSession>}
   */
  async launch(options) {
    const policy = options.guard ?? this.options.policy;
    if (!policy) throw new TypeError("FakeEngine.launch requires a guard policy");
    this.calls.push({ method: "launch", args: [options] });
    const session = new FakeSession({
      policy,
      pages: this.pages,
      calls: this.calls,
      fingerprint: options.fingerprint ?? this.options.fingerprint ?? null,
      storageState: options.storageState ?? this.options.storageState,
      cookies: this.options.cookies,
    });
    this.lastSession = session;
    return session;
  }
}

/** One deterministic fake browser session. */
export class FakeSession {
  /**
   * @param {object} input
   * @param {GuardPolicy} input.policy
   * @param {Map<string, FakePage>} input.pages
   * @param {FakeCall[]} input.calls
   * @param {Fingerprint | null} input.fingerprint
   * @param {StorageState} [input.storageState]
   * @param {Cookie[]} [input.cookies]
   */
  constructor(input) {
    this.engine = "fake";
    this.fingerprint = input.fingerprint;
    this.policy = input.policy;
    this.pages = input.pages;
    this.calls = input.calls;
    this.storage = cloneStorageState(input.storageState);
    this.cookieJar = (input.cookies ?? []).map((cookie) => ({ ...cookie }));
    /** @type {string[]} */
    this.history = [];
    this.url = "about:blank";
    this.closed = false;
    /** @type {Set<(request: RequestInfo) => void>} */
    this.requestListeners = new Set();
  }

  /** @param {string} method @param {unknown[]} args @returns {void} */
  record(method, args) {
    this.calls.push({ method, args });
  }

  /** @param {string} method @returns {void} */
  assertOpen(method) {
    if (this.closed) throw new Error(`FakeSession.${method} called after close`);
  }

  /** @param {string} url @param {boolean} isMainFrame @returns {void} */
  checkNavigation(url, isMainFrame) {
    const decision = evaluateNavigation(this.policy, { url, isMainFrame });
    if (!decision.allow) throw new GuardError(`navigation blocked: ${decision.reason}`);
  }

  /**
   * @param {RequestInfo} request
   * @returns {void}
   */
  emitRequest(request) {
    for (const listener of this.requestListeners) listener(request);
  }

  /**
   * @param {string} url
   * @returns {Promise<void>}
   */
  async goto(url) {
    this.assertOpen("goto");
    this.record("goto", [url]);
    this.checkNavigation(url, true);
    this.history.push(this.url);
    this.url = url;
    const page = this.pages.get(normaliseUrl(url));
    if (!page) return;
    for (const request of page.requests ?? []) {
      this.emitRequest(toRequestInfo(rawRequest(request)));
    }
  }

  /** @returns {Promise<void>} */
  async back() {
    this.assertOpen("back");
    this.record("back", []);
    const previous = this.history.pop();
    if (previous !== undefined) this.url = previous;
  }

  /** @returns {Promise<Buffer>} */
  async screenshot() {
    this.assertOpen("screenshot");
    this.record("screenshot", []);
    return Buffer.from(FAKE_JPEG);
  }

  /** @returns {Promise<string>} */
  async text() {
    this.assertOpen("text");
    this.record("text", []);
    return this.pages.get(normaliseUrl(this.url))?.text ?? "";
  }

  /**
   * @param {string} target
   * @param {import("./types.mjs").ClickOptions} [options]
   * @returns {Promise<void>}
   */
  async click(target, options = {}) {
    this.assertOpen("click");
    this.record("click", [target, options]);
  }

  /**
   * @param {string} text
   * @param {import("./types.mjs").TypeOptions} [options]
   * @returns {Promise<void>}
   */
  async type(text, options = {}) {
    this.assertOpen("type");
    this.record("type", [text, options]);
  }

  /** @param {string} key @returns {Promise<void>} */
  async press(key) {
    this.assertOpen("press");
    this.record("press", [key]);
  }

  /** @param {number} dx @param {number} dy @param {{ x: number, y: number }} [at] @returns {Promise<void>} */
  async scroll(dx, dy, at) {
    this.assertOpen("scroll");
    this.record("scroll", at ? [dx, dy, at] : [dx, dy]);
  }

  /** @returns {string} */
  currentUrl() {
    return this.url;
  }

  /** @returns {Promise<StorageState>} */
  async storageState() {
    this.assertOpen("storageState");
    this.record("storageState", []);
    return cloneStorageState(this.storage);
  }

  /** @returns {Promise<Cookie[]>} */
  async cookies() {
    this.assertOpen("cookies");
    this.record("cookies", []);
    return this.cookieJar.map((cookie) => ({ ...cookie }));
  }

  /**
   * @param {(request: RequestInfo) => void} callback
   * @returns {() => void}
   */
  onRequest(callback) {
    this.assertOpen("onRequest");
    this.record("onRequest", [callback]);
    this.requestListeners.add(callback);
    return () => this.requestListeners.delete(callback);
  }

  /** @returns {Promise<void>} */
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.requestListeners.clear();
    this.record("close", []);
  }
}

/**
 * @param {FakeEngineOptions} [options]
 * @returns {FakeEngine}
 */
export function createFakeEngine(options = {}) {
  return new FakeEngine(options);
}

/**
 * Permissive policy used when a test wants the fake without a site list. It still
 * refuses private destinations because `evaluateNavigation` is always applied.
 *
 * @returns {GuardPolicy}
 */
export function createPermissivePolicy() {
  return createGuardPolicy({ hostRegexes: [/^.*$/] });
}
