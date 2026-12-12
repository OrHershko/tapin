/**
 * Browser engine and session types (PLAN §5.3).
 *
 * This module owns the JSDoc shapes shared by the real
 * adapters (`camoufox`, `chromium`), the test-only `fake` engine, and the gate, plus the
 * small request-classification helpers the adapters share. Keeping
 * them here prevents gate logic from depending on a concrete browser.
 */

/**
 * A BrowserForge/Camoufox fingerprint. Treated as opaque data: the engine only checks
 * that it looks like a Firefox fingerprint before persisting it.
 *
 * @typedef {Record<string, unknown>} Fingerprint
 */

/**
 * @typedef {object} Cookie
 * @property {string} name
 * @property {string} value
 * @property {string} domain
 * @property {string} path
 * @property {number} expires
 * @property {boolean} httpOnly
 * @property {boolean} secure
 * @property {"Strict" | "Lax" | "None"} [sameSite]
 */

/**
 * @typedef {object} OriginState
 * @property {string} origin
 * @property {{ name: string, value: string }[]} localStorage
 */

/**
 * @typedef {object} StorageState
 * @property {Cookie[]} cookies
 * @property {OriginState[]} origins
 */

/**
 * Bounded request metadata for capture. Header values and body values never leave the
 * browser engine: the gate receives names/keys only (PLAN §4/I3).
 *
 * @typedef {object} RequestInfo
 * @property {string} url URL with the query string and fragment removed.
 * @property {string[]} queryKeys Query-parameter names in their original order.
 * @property {string} method
 * @property {string} resourceType
 * @property {string[]} headerNames Lowercase request header names, sorted, pseudo-headers removed.
 * @property {string[] | null} bodyKeys JSON body keys, or a marker like `(non-json)`.
 */

/**
 * @typedef {object} LaunchOptions
 * @property {import("../guard.mjs").GuardPolicy} guard Policy installed before the first request.
 * @property {string} [profileDir] Persistent profile directory (one of the two profile inputs).
 * @property {StorageState} [storageState] Restored cookies/localStorage for this window.
 * @property {Fingerprint} [fingerprint] Previously persisted Camoufox fingerprint.
 * @property {boolean} [headless] Defaults to false: the owner must be able to see the window.
 * @property {string} [locale] Browser locale, default `en-US`.
 * @property {string} [os] Fingerprint target OS, default is derived from the host.
 */

/**
 * @typedef {object} ClickOptions
 * @property {boolean} [text] Treat the target as visible text instead of a selector.
 * @property {boolean} [exact] Exact text match when `text` is true.
 * @property {number} [nth] Zero-based match index.
 * @property {number} [timeout] Milliseconds, default 8000.
 */

/**
 * @typedef {object} TypeOptions
 * @property {string} [selector] Element to focus before typing.
 * @property {number} [nth] Zero-based match index for `selector`.
 * @property {boolean} [clear] Select-all and delete before typing.
 * @property {number} [delay] Per-key delay in milliseconds, default 15.
 */

/**
 * @typedef {object} Session
 * @property {string} engine Engine name that produced this session.
 * @property {Fingerprint | null} fingerprint Fingerprint actually used (Camoufox), for persistence.
 * @property {(url: string) => Promise<void>} goto Navigate the main frame; throws GuardError when blocked.
 * @property {() => Promise<void>} back Browser history back.
 * @property {() => Promise<Buffer>} screenshot JPEG screenshot.
 * @property {() => Promise<string>} text Visible body text (bounded).
 * @property {(target: string, options?: ClickOptions) => Promise<void>} click Click by selector or text.
 * @property {(text: string, options?: TypeOptions) => Promise<void>} type Type text; never submits.
 * @property {(key: string) => Promise<void>} press Press one key.
 * @property {(dx: number, dy: number, at?: { x: number, y: number }) => Promise<void>} scroll Scroll by pixels; `at` is the pointer position (viewport px) the wheel turns under, so a nested scroller under the finger gets it.
 * @property {() => string} currentUrl Current page URL (may contain a query string).
 * @property {() => Promise<StorageState>} storageState Cookies and origin localStorage.
 * @property {() => Promise<Cookie[]>} cookies All context cookies.
 * @property {(callback: (request: RequestInfo) => void) => () => void} onRequest Subscribe to request metadata; returns an unsubscribe function.
 * @property {() => Promise<void>} close Close the page, context and browser; idempotent.
 * @property {unknown} [page] Internal/test handle to the Playwright page.
 * @property {unknown} [context] Internal/test handle to the Playwright context.
 */

/**
 * @typedef {object} Engine
 * @property {string} name
 * @property {(options: LaunchOptions) => Promise<Session>} launch
 */

/** @typedef {{ address: string, family?: number }} LookupAddress */

/**
 * @typedef {(host: string, options: { all: true }) => Promise<LookupAddress[]>} DnsLookup
 */

/**
 * @typedef {object} EngineDeps
 * @property {PlaywrightModule} playwright
 * @property {CamoufoxModule} [camoufox]
 * @property {DnsLookup} [dnsLookup] Test seam for the Chromium private-address check.
 * @property {() => number} [now] Clock used by the DNS cache.
 * @property {import("../../logger.mjs").Logger} [logger]
 */

/**
 * Minimal Playwright surface used by the adapters. The real modules satisfy it
 * structurally; tests can pass small fakes without importing a browser.
 *
 * @typedef {object} PlaywrightModule
 * @property {BrowserType} firefox
 * @property {BrowserType} chromium
 */

/**
 * @typedef {object} BrowserType
 * @property {(options: Record<string, unknown>) => Promise<RawBrowser>} launch
 * @property {(dir: string, options: Record<string, unknown>) => Promise<RawContext>} launchPersistentContext
 */

/**
 * @typedef {object} RawBrowser
 * @property {(options: Record<string, unknown>) => Promise<RawContext>} newContext
 * @property {() => Promise<void>} close
 */

/**
 * @typedef {object} RawContext
 * @property {(pattern: string, handler: (route: RawRoute) => Promise<void>) => Promise<void>} route
 * @property {() => Promise<RawPage>} newPage
 * @property {() => RawPage[]} pages
 * @property {(event: string, handler: (value: unknown) => void) => void} on
 * @property {() => Promise<StorageState>} storageState
 * @property {() => Promise<Cookie[]>} cookies
 * @property {() => RawBrowser | null} browser
 * @property {() => Promise<void>} close
 * @property {(page: RawPage | RawFrame) => Promise<RawCdp>} newCDPSession
 *   For a Page: the page target's session. For a Frame: the frame's own session when it
 *   is out-of-process (Playwright throws for same-process frames).
 */

/**
 * @typedef {object} RawRoute
 * @property {() => RawRequest} request
 * @property {(reason?: string) => Promise<void>} abort
 * @property {() => Promise<void>} continue
 */

/**
 * @typedef {object} RawRequest
 * @property {() => string} url
 * @property {() => boolean} isNavigationRequest
 * @property {() => RawFrame} frame
 * @property {() => string} method
 * @property {() => string} resourceType
 * @property {() => Record<string, string>} headers
 * @property {() => string | null} postData
 */

/**
 * @typedef {object} RawFrame
 * @property {() => RawFrame | null} parentFrame
 * @property {() => string} [name]
 * @property {() => string} url Final URL of the frame's current document.
 * @property {(url: string, options?: Record<string, unknown>) => Promise<unknown>} [goto] Navigate this frame.
 * @property {() => boolean} [isDetached] True once the frame has been removed from the page.
 */

/**
 * @typedef {object} RawLocator
 * @property {(index: number) => RawLocator} nth
 * @property {(options: Record<string, unknown>) => Promise<void>} click
 */

/**
 * @typedef {object} RawKeyboard
 * @property {(text: string, options: Record<string, unknown>) => Promise<void>} type
 * @property {(key: string) => Promise<void>} press
 */

/**
 * @typedef {object} RawMouse
 * @property {(x: number, y: number) => Promise<void>} move
 * @property {(dx: number, dy: number) => Promise<void>} wheel
 */

/**
 * @typedef {object} RawPage
 * @property {() => string} url
 * @property {() => RawFrame} mainFrame The page's main frame (identity is stable).
 * @property {(url: string, options: Record<string, unknown>) => Promise<unknown>} goto
 * @property {(options: Record<string, unknown>) => Promise<unknown>} goBack
 * @property {(options: Record<string, unknown>) => Promise<Uint8Array>} screenshot
 * @property {(fn: (() => unknown) | string, arg?: unknown) => Promise<unknown>} evaluate
 * @property {(event: string, handler: (value: unknown) => void) => void} on
 *  * @property {(text: string, options: Record<string, unknown>) => RawLocator} getByText
 * @property {(selector: string) => RawLocator} locator
 * @property {RawKeyboard} keyboard
 * @property {RawMouse} mouse
 * @property {() => Promise<void>} close
 */

/**
 * @typedef {object} RawCdp
 * @property {(method: string, params?: Record<string, unknown>) => Promise<unknown>} send
 * @property {(event: string, handler: (value: unknown) => void) => void} on
 * @property {() => Promise<void>} [detach]
 */

/**
 * @typedef {object} CamoufoxModule
 * @property {(options: Record<string, unknown>) => Promise<Record<string, unknown>>} launchOptions
 * @property {(window?: unknown, config?: Record<string, unknown>) => Fingerprint} [generateFingerprint]
 */

/** @typedef {import("../../logger.mjs").Logger} Logger */

/** @param {string} url @returns {string} */
export function queryless(url) {
  try {
    const parsed = new URL(url);
    parsed.search = "";
    parsed.hash = "";
    return parsed.href.slice(0, 300);
  } catch {
    return String(url).split("?")[0].slice(0, 300);
  }
}

/** @param {string} url @returns {string[]} */
export function queryNames(url) {
  try {
    return [...new URL(url).searchParams.keys()];
  } catch {
    return [];
  }
}

/** @param {Logger | undefined} logger @param {string} reason @param {string} url @returns {void} */
export function logBlocked(logger, reason, url) {
  // warn, not debug: a blocked navigation is what the owner must be able to read when a login stops
  // working, and the gate's default level is info (the debug line was invisible in the first real run).
  logger?.warn("browser request blocked", { reason, url: queryless(url) });
}

/** @param {RawRequest} request @returns {boolean} */
export function isTopNavigation(request) {
  try {
    return request.isNavigationRequest() && request.frame().parentFrame() === null;
  } catch {
    // Detached frame: keep the stricter interpretation when Playwright says navigation.
    return request.isNavigationRequest();
  }
}

/** @param {RawRequest} request @returns {RequestInfo} */
export function toRequestInfo(request) {
  const url = request.url();
  const headerNames = Object.keys(request.headers())
    .filter((name) => !name.startsWith(":"))
    .sort();
  const postData = request.postData();
  let bodyKeys = null;
  if (postData) {
    try {
      const parsed = JSON.parse(postData);
      if (Array.isArray(parsed)) bodyKeys = ["(array)"];
      else if (parsed && typeof parsed === "object") bodyKeys = Object.keys(parsed);
      else bodyKeys = ["(primitive)"];
    } catch {
      bodyKeys = ["(non-json)"];
    }
  }
  return {
    url: queryless(url),
    queryKeys: queryNames(url),
    method: request.method(),
    resourceType: request.resourceType(),
    headerNames,
    bodyKeys,
  };
}

/** @param {RawPage} page @param {Set<(request: RequestInfo) => void>} listeners @param {Logger | undefined} logger @returns {void} */
export function attachCapture(page, listeners, logger) {
  page.on("request", (value) => {
    if (listeners.size === 0) return;
    let info;
    try {
      info = toRequestInfo(/** @type {RawRequest} */ (value));
    } catch (error) {
      logger?.debug("request metadata unavailable", { error: String(error) });
      return;
    }
    for (const listener of listeners) {
      try {
        listener(info);
      } catch (error) {
        logger?.debug("request listener failed", { error: String(error) });
      }
    }
  });
}

/** @param {RawContext} context @param {RawPage} page @param {Logger | undefined} logger @returns {void} */
export function closePopups(context, page, logger) {
  context.on("page", (value) => {
    const opened = /** @type {RawPage} */ (value);
    if (opened === page) return;
    opened.close().catch((error) => {
      logger?.debug("popup close failed", { error: String(error) });
    });
  });
}

/** @param {{ page: RawPage, context: RawContext, browser: RawBrowser | null }} opened @param {Logger | undefined} logger @returns {Promise<void>} */
export async function closeOpened(opened, logger) {
  await opened.page.close().catch((error) => {
    logger?.debug("page close failed", { error: String(error) });
  });
  await opened.context.close().catch((error) => {
    logger?.debug("context close failed", { error: String(error) });
  });
  await opened.browser?.close().catch((error) => {
    logger?.debug("browser close failed", { error: String(error) });
  });
}

/** @param {RawPage} page @param {Logger | undefined} logger @returns {Promise<void>} */
export async function goBack(page, logger) {
  try {
    await page.goBack({ waitUntil: "domcontentloaded", timeout: 15000 });
  } catch (error) {
    logger?.debug("history back failed", { error: String(error) });
  }
}

/** @param {RawPage} page @param {string} target @param {ClickOptions} options @returns {Promise<void>} */
export async function clickTarget(page, target, options) {
  const locator = options.text
    ? page.getByText(target, { exact: options.exact === true })
    : page.locator(target);
  await locator.nth(options.nth ?? 0).click({ timeout: options.timeout ?? 8000 });
}

/** @param {RawPage} page @param {string} text @param {TypeOptions} options @returns {Promise<void>} */
export async function typeInto(page, text, options) {
  if (options.selector) {
    await page
      .locator(options.selector)
      .nth(options.nth ?? 0)
      .click({ timeout: 8000 });
  }
  if (options.clear) {
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Backspace");
  }
  await page.keyboard.type(text, { delay: options.delay ?? 15 });
}
