/**
 * Playwright Chromium engine adapter.
 *
 * Purpose: launch the installed Chromium with a sandboxed process and install both
 * Chromium navigation guards before the first request.
 *
 * Invariants this module protects (PLAN §4/I4):
 * - a Playwright route checks the first request of every frame and all subresources;
 * - a CDP `Fetch` handler checks every redirect hop, with the main frame id read once
 *   at startup (asking for it inside the paused handler deadlocks the first load);
 * - the paused-request handler only awaits the final Fetch command, never another CDP
 *   round-trip;
 * - popups are closed and service workers blocked;
 * - Chromium runs with `chromiumSandbox: true`, no `--no-sandbox`, and Playwright's
 *   pipe transport (no debugging port).
 *
 * The `playwright-core` module is injected by `createEngine`; no browser is imported by
 * unit tests.
 */

import dns from "node:dns";

import { GuardError } from "../../errors.mjs";

import { decideByKind, decideByKindWithAddresses, requestKind } from "./classify.mjs";
import {
  attachCapture,
  closeOpened,
  closePopups,
  clickTarget,
  goBack,
  logBlocked,
  typeInto,
} from "./types.mjs";

/** @typedef {import("./types.mjs").DnsLookup} DnsLookup */
/** @typedef {import("./types.mjs").Engine} Engine */
/** @typedef {import("./types.mjs").EngineDeps} EngineDeps */
/** @typedef {import("./types.mjs").LaunchOptions} LaunchOptions */
/** @typedef {import("./types.mjs").RawBrowser} RawBrowser */
/** @typedef {import("./types.mjs").RawCdp} RawCdp */
/** @typedef {import("./types.mjs").RawContext} RawContext */
/** @typedef {import("./types.mjs").RawPage} RawPage */
/** @typedef {import("./types.mjs").Session} Session */
/** @typedef {import("../guard.mjs").GuardDecision} GuardDecision */
/** @typedef {import("../guard.mjs").GuardPolicy} GuardPolicy */
/** @typedef {import("../../logger.mjs").Logger} Logger */

const DNS_TIMEOUT_MS = 3000;
const DNS_TTL_MS = 5 * 60 * 1000;
const DNS_MAX_ENTRIES = 500;

/**
 * @typedef {object} FetchPausedEvent
 * @property {string} requestId
 * @property {string} resourceType
 * @property {string} [frameId]
 * @property {{ url: string }} request
 * @property {string} [redirectedRequestId]
 */

/**
 * Resolve names before allowing a request. Unresolvable names return an empty set,
 * which the guard treats as private (fail closed).
 *
 * @param {DnsLookup} lookup
 * @param {() => number} now
 * @returns {(host: string) => Promise<string[]>}
 */
function createResolver(lookup, now) {
  /** @type {Map<string, { at: number, addresses: string[] }>} */
  const cache = new Map();
  return async (host) => {
    const hit = cache.get(host);
    if (hit && now() - hit.at < DNS_TTL_MS) return hit.addresses;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    try {
      const timeout = /** @type {Promise<never>} */ (
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("dns timeout")), DNS_TIMEOUT_MS);
        })
      );
      const result = await Promise.race([lookup(host, { all: true }), timeout]);
      const addresses = result.map((entry) => String(entry.address));
      cache.set(host, { at: now(), addresses });
      if (cache.size > DNS_MAX_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      return addresses;
    } catch {
      // Unresolvable or timed out: the caller receives [] and blocks the request.
      return [];
    } finally {
      clearTimeout(timer);
    }
  };
}

/** @param {string} url @returns {boolean} */
function needsResolution(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * @param {GuardPolicy} policy
 * @param {string} url
 * @param {import("./classify.mjs").RequestKind} kind
 * @returns {GuardDecision}
 */
function quickDecision(policy, url, kind) {
  return decideByKind(policy, url, kind);
}

/**
 * @param {GuardPolicy} policy
 * @param {string} url
 * @param {import("./classify.mjs").RequestKind} kind
 * @param {(host: string) => Promise<string[]>} resolve
 * @returns {Promise<GuardDecision>}
 */
async function decideUrl(policy, url, kind, resolve) {
  const quick = quickDecision(policy, url, kind);
  if (!quick.allow || !needsResolution(url)) return quick;
  const host = new URL(url).hostname;
  const resolvedAddresses = await resolve(host);
  return decideByKindWithAddresses(policy, url, kind, resolvedAddresses);
}

/**
 * @param {RawContext} context
 * @param {GuardPolicy} policy
 * @param {(host: string) => Promise<string[]>} resolve
 * @param {Logger | undefined} logger
 * @returns {Promise<void>}
 */
async function installRouteGuard(context, policy, resolve, logger) {
  await context.route("**/*", async (route) => {
    const request = route.request();
    const decision = await decideUrl(policy, request.url(), requestKind(request), resolve);
    if (!decision.allow) {
      logBlocked(logger, decision.reason, request.url());
      await route.abort("blockedbyclient");
      return;
    }
    await route.continue();
  });
}

/**
 * Classify a paused CDP request: `Document` in the main frame is a main-frame navigation,
 * `Document` in any other frame is an IFRAME DOCUMENT (https only, PLAN I4), everything else
 * is a subresource. When the main frame id could not be read, every Document is treated as
 * main (the stricter reading).
 *
 * @param {FetchPausedEvent} event
 * @param {string} mainFrame
 * @returns {import("./classify.mjs").RequestKind}
 */
function pausedKind(event, mainFrame) {
  if (event.resourceType !== "Document") return "resource";
  return !mainFrame || event.frameId === mainFrame ? "main" : "frame";
}

/**
 * @param {RawCdp} cdp
 * @param {FetchPausedEvent} event
 * @param {GuardPolicy} policy
 * @param {(host: string) => Promise<string[]>} resolve
 * @param {string} mainFrame
 * @param {Logger | undefined} logger
 * @returns {Promise<void>}
 */
async function handlePaused(cdp, event, policy, resolve, mainFrame, logger) {
  const decision = await decideUrlSafe(
    policy,
    event.request.url,
    pausedKind(event, mainFrame),
    resolve,
    logger,
  );
  if (!decision.allow) logBlocked(logger, decision.reason, event.request.url);
  try {
    await cdp.send(
      decision.allow ? "Fetch.continueRequest" : "Fetch.failRequest",
      decision.allow
        ? { requestId: event.requestId }
        : { requestId: event.requestId, errorReason: "BlockedByClient" },
    );
  } catch (error) {
    logger?.debug("cdp request handling failed", { error: String(error) });
  }
}

/**
 * @param {GuardPolicy} policy
 * @param {string} url
 * @param {import("./classify.mjs").RequestKind} kind
 * @param {(host: string) => Promise<string[]>} resolve
 * @param {Logger | undefined} logger
 * @returns {Promise<GuardDecision>}
 */
async function decideUrlSafe(policy, url, kind, resolve, logger) {
  try {
    return await decideUrl(policy, url, kind, resolve);
  } catch (error) {
    logger?.debug("cdp guard decision failed", { error: String(error) });
    return { allow: false, reason: "guard-error" };
  }
}

/**
 * @param {RawContext} context
 * @param {RawPage} page
 * @param {GuardPolicy} policy
 * @param {(host: string) => Promise<string[]>} resolve
 * @param {Logger | undefined} logger
 * @returns {Promise<RawCdp>}
 */
async function installCdpGuard(context, page, policy, resolve, logger) {
  const cdp = await context.newCDPSession(page);
  let mainFrame = "";
  try {
    const tree = /** @type {{ frameTree: { frame: { id: string } } }} */ (
      await cdp.send("Page.getFrameTree")
    );
    mainFrame = tree.frameTree.frame.id;
  } catch (error) {
    logger?.debug("main frame id unavailable; treating all Document requests as main", {
      error: String(error),
    });
  }
  cdp.on("Fetch.requestPaused", (value) => {
    const event = /** @type {FetchPausedEvent} */ (value);
    handlePaused(cdp, event, policy, resolve, mainFrame, logger).catch((error) => {
      logger?.debug("fetch guard failed", { error: String(error) });
    });
  });
  await cdp.send("Fetch.enable", {
    patterns: [{ urlPattern: "*", requestStage: "Request" }],
  });
  return cdp;
}

/**
 * @param {import("./types.mjs").PlaywrightModule} playwright
 * @param {LaunchOptions} options
 * @param {Logger | undefined} logger
 * @returns {Promise<{ browser: RawBrowser | null, context: RawContext, page: RawPage }>}
 */
async function openBrowser(playwright, options, logger) {
  const launchOptions = {
    headless: options.headless ?? false,
    chromiumSandbox: true,
    // Playwright drives Chromium over its own pipe transport by default and rejects an
    // explicit --remote-debugging-pipe arg, so no debugging flag is passed at all: no debug
    // port is ever opened.
    args: ["--window-size=470,980", "--window-position=0,0"],
  };
  const contextOptions = {
    viewport: { width: 430, height: 860 },
    serviceWorkers: "block",
    locale: options.locale ?? "en-US",
    ...(options.storageState ? { storageState: options.storageState } : {}),
  };
  if (options.profileDir) {
    const context = await playwright.chromium.launchPersistentContext(
      options.profileDir,
      /** @type {Record<string, unknown>} */ ({ ...launchOptions, ...contextOptions }),
    );
    const page = context.pages()[0] ?? (await context.newPage());
    return { browser: context.browser(), context, page };
  }
  const browser = await playwright.chromium.launch(launchOptions);
  try {
    const context = await browser.newContext(contextOptions);
    const page = context.pages()[0] ?? (await context.newPage());
    return { browser, context, page };
  } catch (error) {
    await browser.close().catch((closeError) => {
      logger?.debug("browser close after launch failure failed", { error: String(closeError) });
    });
    throw error;
  }
}

/**
 * @param {RawPage} page
 * @param {GuardPolicy} policy
 * @param {(host: string) => Promise<string[]>} resolve
 * @param {string} url
 * @returns {Promise<void>}
 */
async function guardedGoto(page, policy, resolve, url) {
  const decision = await decideUrl(policy, url, "main", resolve);
  if (!decision.allow) throw new GuardError(`navigation blocked: ${decision.reason}`);
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
}

/**
 * @param {{ page: RawPage, context: RawContext, browser: RawBrowser | null }} opened
 * @param {GuardPolicy} policy
 * @param {(host: string) => Promise<string[]>} resolve
 * @param {Logger | undefined} logger
 * @returns {Session}
 */
function makeSession(opened, policy, resolve, logger) {
  const { page, context } = opened;
  /** @type {Set<(request: import("./types.mjs").RequestInfo) => void>} */
  const listeners = new Set();
  attachCapture(page, listeners, logger);
  return {
    engine: "chromium",
    fingerprint: null,
    page,
    context,
    goto: (url) => guardedGoto(page, policy, resolve, url),
    back: () => goBack(page, logger),
    screenshot: async () =>
      Buffer.from(await page.screenshot({ type: "jpeg", quality: 70, timeout: 8000 })),
    text: async () => String(await page.evaluate("document.body.innerText.slice(0, 8000)")),
    click: (target, options = {}) => clickTarget(page, target, options),
    type: (text, options = {}) => typeInto(page, text, options),
    press: (key) => page.keyboard.press(key),
    scroll: (dx, dy) => page.mouse.wheel(dx, dy),
    currentUrl: () => page.url(),
    storageState: () => context.storageState(),
    cookies: () => context.cookies(),
    onRequest: (callback) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    close: () => closeOpened(opened, logger),
  };
}

/**
 * @param {EngineDeps} deps
 * @returns {Engine}
 */
export function createChromiumEngine(deps) {
  const { playwright, logger } = deps;
  const lookup = deps.dnsLookup ?? /** @type {DnsLookup} */ (dns.promises.lookup);
  const resolve = createResolver(lookup, deps.now ?? Date.now);
  return {
    name: "chromium",
    async launch(options) {
      const guard = options.guard;
      if (!guard) throw new TypeError("launch requires a guard policy");
      const opened = await openBrowser(playwright, options, logger);
      try {
        await installRouteGuard(opened.context, guard, resolve, logger);
        await installCdpGuard(opened.context, opened.page, guard, resolve, logger);
        closePopups(opened.context, opened.page, logger);
        return makeSession(opened, guard, resolve, logger);
      } catch (error) {
        await closeOpened(opened, logger);
        throw error;
      }
    },
  };
}
