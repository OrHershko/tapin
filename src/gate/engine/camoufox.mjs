/**
 * Camoufox engine adapter (Firefox family).
 *
 * Purpose: launch the pinned Camoufox build with a stable per-profile fingerprint and
 * install the navigation guard before the first request.
 *
 * Invariants this module protects (PLAN §4/I4):
 * - the PAC is installed through `network.proxy.autoconfig_url` as a data URL, so
 *   Firefox enforces the private-host rule on every request including redirect hops;
 * - a Playwright route additionally decides what the PAC cannot see (it has no frame context):
 *   the main-frame allowlist, iframe documents (https to a public host only) and the
 *   subresource rules;
 * - because Playwright calls a route handler only for the FIRST url of a redirect chain,
 *   a `framenavigated` outcome guard re-evaluates the FINAL url of every frame and navigates
 *   a violating frame back to a safe document (redirect-hop destinations included);
 * - popups are closed and service workers blocked;
 * - the fingerprint passed in is the fingerprint actually used (cloned, never mutated),
 *   so the caller can persist it for session continuity. This is stable device identity
 *   for session continuity, not a technique for changing how a site evaluates the browser.
 *
 * No browser module is imported here: the `camoufox-js` and `playwright-core` modules
 * are injected by `createEngine`, which keeps unit tests browser-free.
 */

import { GuardError } from "../../errors.mjs";
import { evaluateFrameDocument, evaluateNavigation } from "../guard.mjs";
import { buildPac, pacDataUrl } from "../pac.mjs";
import { decideByKind, requestKind } from "./classify.mjs";
import {
  attachCapture,
  closeOpened,
  closePopups,
  clickTarget,
  goBack,
  logBlocked,
  queryless,
  typeInto,
} from "./types.mjs";

/** @typedef {import("./types.mjs").CamoufoxModule} CamoufoxModule */
/** @typedef {import("./types.mjs").Engine} Engine */
/** @typedef {import("./types.mjs").EngineDeps} EngineDeps */
/** @typedef {import("./types.mjs").Fingerprint} Fingerprint */
/** @typedef {import("./types.mjs").LaunchOptions} LaunchOptions */
/** @typedef {import("./types.mjs").RawContext} RawContext */
/** @typedef {import("./types.mjs").RawFrame} RawFrame */
/** @typedef {import("./types.mjs").RawPage} RawPage */
/** @typedef {import("./types.mjs").Session} Session */
/** @typedef {import("../guard.mjs").GuardDecision} GuardDecision */
/** @typedef {import("../guard.mjs").GuardPolicy} GuardPolicy */
/** @typedef {import("../../logger.mjs").Logger} Logger */

/** @param {unknown} value @returns {value is Fingerprint} */
function isFingerprint(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = /** @type {{ navigator?: unknown, screen?: unknown }} */ (value);
  if (!candidate.navigator || typeof candidate.navigator !== "object") return false;
  if (!candidate.screen || typeof candidate.screen !== "object") return false;
  const navigator = /** @type {{ userAgent?: unknown }} */ (candidate.navigator);
  return typeof navigator.userAgent === "string" && navigator.userAgent.includes("Firefox");
}

/**
 * Return the fingerprint to launch with. A stored fingerprint wins; otherwise ask the
 * injected generator for one so the first run can be persisted too.
 *
 * @param {CamoufoxModule} camoufox
 * @param {Fingerprint | undefined} stored
 * @param {string} os
 * @param {Logger | undefined} logger
 * @returns {Fingerprint | null}
 */
function prepareFingerprint(camoufox, stored, os, logger) {
  if (stored !== undefined) {
    if (!isFingerprint(stored)) {
      throw new TypeError("stored fingerprint is not a Firefox fingerprint");
    }
    return structuredClone(stored);
  }
  if (typeof camoufox.generateFingerprint !== "function") {
    logger?.warn("camoufox will generate a random fingerprint; it cannot be persisted");
    return null;
  }
  const generated = camoufox.generateFingerprint(undefined, {
    screen: undefined,
    operatingSystems: [os],
  });
  if (!isFingerprint(generated)) throw new TypeError("camoufox generated an invalid fingerprint");
  return generated;
}

/** @returns {string} */
function hostOs() {
  if (process.platform === "win32") return "windows";
  if (process.platform === "darwin") return "macos";
  return "linux";
}

/**
 * `camoufox-js` picks a locale's languages with a statistical selector whose CLDR XML is read
 * ASYNCHRONOUSLY in the module constructor. For a bare two-letter locale (`"en"`, the config
 * default) it takes that path, reads `root.territoryInfo` before the parse finished, and throws
 * `TypeError: Cannot read properties of undefined (reading 'territoryInfo')` — which failed every
 * unlock at browser launch (three of those burn a pairing as a lockout). A language-and-region
 * locale takes camoufox's other branch and never touches the selector, so qualify a bare language
 * with the region CLDR itself would pick (`en` -> `en-US`, `he` -> `he-IL`).
 *
 * @param {string} locale
 * @returns {string}
 */
export function qualifyLocale(locale) {
  if (!/^[a-z]{2}$/.test(locale)) return locale;
  try {
    const region = new Intl.Locale(locale).maximize().region;
    if (region) return `${locale}-${region}`;
  } catch {
    // fall through: an unexpandable tag is better left alone than silently mangled
  }
  return locale;
}

/**
 * @param {LaunchOptions} options
 * @param {GuardPolicy} guard
 * @param {Fingerprint | null} fingerprint
 * @param {CamoufoxModule} camoufox
 * @returns {Promise<Record<string, unknown>>}
 */
async function buildLaunchOptions(options, guard, fingerprint, camoufox) {
  return camoufox.launchOptions({
    headless: options.headless ?? false,
    os: options.os ?? hostOs(),
    locale: qualifyLocale(options.locale ?? "en-US"),
    humanize: false,
    fingerprint: fingerprint ?? undefined,
    i_know_what_im_doing: false,
    firefox_user_prefs: {
      "network.proxy.type": 2,
      "network.proxy.autoconfig_url": pacDataUrl(buildPac(guard)),
      "network.proxy.allow_hijacking_localhost": true,
      "network.proxy.no_proxies_on": "",
      // Firefox marks a failing proxy as down and, with the default failover_direct=true,
      // sends later requests DIRECT -- bypassing the PAC and reaching blocked targets. The
      // dead proxy must stay fatal for the life of this profile, so disable that fallback.
      "network.proxy.failover_direct": false,
      "network.proxy.failover_timeout": 0,
    },
  });
}

/**
 * @param {EngineDeps["playwright"]} playwright
 * @param {LaunchOptions} options
 * @param {Record<string, unknown>} launchOptions
 * @param {Logger | undefined} logger
 * @returns {Promise<{ browser: import("./types.mjs").RawBrowser | null, context: RawContext, page: RawPage }>}
 */
async function openBrowser(playwright, options, launchOptions, logger) {
  const contextOptions = {
    viewport: { width: 430, height: 860 },
    serviceWorkers: "block",
    locale: qualifyLocale(options.locale ?? "en-US"),
    ...(options.storageState ? { storageState: options.storageState } : {}),
  };
  if (options.profileDir) {
    const context = await playwright.firefox.launchPersistentContext(
      options.profileDir,
      /** @type {Record<string, unknown>} */ ({ ...launchOptions, ...contextOptions }),
    );
    const page = context.pages()[0] ?? (await context.newPage());
    return { browser: context.browser(), context, page };
  }
  const browser = await playwright.firefox.launch(launchOptions);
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
 * @param {RawContext} context
 * @param {GuardPolicy} policy
 * @param {Logger | undefined} logger
 * @returns {Promise<void>}
 */
async function installRouteGuard(context, policy, logger) {
  await context.route("**/*", async (route) => {
    const request = route.request();
    // Main-frame navigation / iframe document / subresource: the PAC below cannot see frame
    // kinds, so the route decides them here (iframe documents must be https, PLAN I4).
    const decision = decideByKind(policy, request.url(), requestKind(request));
    if (!decision.allow) {
      logBlocked(logger, decision.reason, request.url());
      await route.abort("blockedbyclient");
      return;
    }
    await route.continue();
  });
}

/**
 * @param {RawPage} page
 * @param {GuardPolicy} policy
 * @param {string} url
 * @returns {Promise<void>}
 */
async function guardedGoto(page, policy, url) {
  const decision = evaluateNavigation(policy, { url, isMainFrame: true });
  if (!decision.allow) throw new GuardError(`navigation blocked: ${decision.reason}`);
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
}

/**
 * Decide the FINAL url of a committed frame navigation. `about:blank` carries no network
 * destination and stays allowed (it is the initial document); every other main-frame url
 * goes through `evaluateNavigation`, every child-frame url through `evaluateFrameDocument`.
 *
 * @param {GuardPolicy} policy
 * @param {string} url
 * @param {boolean} isMain
 * @returns {GuardDecision}
 */
function decideOutcome(policy, url, isMain) {
  if (url === "about:blank") return { allow: true, reason: "ok" };
  return isMain
    ? evaluateNavigation(policy, { url, isMainFrame: true })
    : evaluateFrameDocument(policy, { url });
}

/**
 * Outcome guard for redirect chains (F2). Playwright calls a route handler only for the
 * FIRST url of a redirect chain (the routing NOTE in playwright-core's Page typings) and the
 * PAC diverts only private targets, so a 302 from an allowed page can commit a destination
 * the request-time guard never checked. `framenavigated` reports the FINAL url of every
 * frame, so the destination is re-evaluated there; on a violation the frame is navigated
 * back to a safe document: the last allowed main-frame url for the main frame, `about:blank`
 * for a child frame. The handler itself never awaits a Playwright command — the recovery
 * runs detached, like the CDP paused-request handler must (awaiting inside a paused
 * handler deadlocks the first load). A repeated violation of the same url recovers to
 * `about:blank`, so a site that keeps redirecting to the blocked target cannot loop the
 * recovery.
 *
 * @param {RawPage} page
 * @param {GuardPolicy} policy
 * @param {Logger | undefined} logger
 * @returns {void}
 */
function installOutcomeGuard(page, policy, logger) {
  let lastAllowedMain = "about:blank";
  /** @type {Set<string>} Final urls already recovered from; a repeat goes to about:blank. */
  const blocked = new Set();
  let recovering = false;
  page.on("framenavigated", (value) => {
    const frame = /** @type {RawFrame} */ (value);
    const url = frame.url();
    const isMain = frame === page.mainFrame();
    const decision = decideOutcome(policy, url, isMain);
    if (decision.allow) {
      if (isMain) lastAllowedMain = url;
      return;
    }
    logBlocked(logger, decision.reason, url);
    if (recovering) return;
    recovering = true;
    // A url the guard already recovered from goes straight to about:blank, so a site that
    // keeps redirecting to a blocked target cannot loop the recovery.
    const target = isMain && !blocked.has(url) ? lastAllowedMain : "about:blank";
    blocked.add(url);
    frame
      .goto?.(target, { waitUntil: "domcontentloaded", timeout: 10000 })
      ?.catch((error) => {
        logger?.warn("outcome guard recovery failed; closing the page", {
          error: String(error),
        });
        return page.close().catch(() => {});
      })
      ?.finally(() => {
        recovering = false;
      });
  });
}

/** @param {RawPage} page @returns {string} The page's current url without its query, or "" when unavailable. */
function safeUrl(page) {
  try {
    return queryless(page.url());
  } catch {
    return "";
  }
}

/**
 * @param {{ page: RawPage, context: RawContext, browser: import("./types.mjs").RawBrowser | null }} opened
 * @param {GuardPolicy} policy
 * @param {Fingerprint | null} fingerprint
 * @param {Logger | undefined} logger
 * @returns {Session}
 */
function makeSession(opened, policy, fingerprint, logger) {
  const { page, context } = opened;
  /** @type {Set<(request: import("./types.mjs").RequestInfo) => void>} */
  const listeners = new Set();
  attachCapture(page, listeners, logger);
  // The session has exactly one page. If it ever closes (the site called window.close(), the guard
  // closed it, the browser crashed) every route fails with "Target page ... has been closed" and the
  // log was silent about why; say so at warn level, with the last URL it showed.
  page.on("close", () => {
    logger?.warn("main page closed", { lastUrl: safeUrl(page) });
  });
  return {
    engine: "camoufox",
    fingerprint,
    page,
    context,
    goto: (url) => guardedGoto(page, policy, url),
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
export function createCamoufoxEngine(deps) {
  if (!deps.camoufox) throw new TypeError("camoufox engine requires the camoufox-js module");
  const { camoufox, playwright, logger } = deps;
  return {
    name: "camoufox",
    async launch(options) {
      const guard = options.guard;
      if (!guard) throw new TypeError("launch requires a guard policy");
      const os = options.os ?? hostOs();
      const fingerprint = prepareFingerprint(camoufox, options.fingerprint, os, logger);
      const launchOptions = await buildLaunchOptions(options, guard, fingerprint, camoufox);
      const opened = await openBrowser(playwright, options, launchOptions, logger);
      try {
        await installRouteGuard(opened.context, guard, logger);
        installOutcomeGuard(opened.page, guard, logger);
        closePopups(opened.context, opened.page, logger);
        return makeSession(opened, guard, fingerprint, logger);
      } catch (error) {
        await closeOpened(opened, logger);
        throw error;
      }
    },
  };
}
