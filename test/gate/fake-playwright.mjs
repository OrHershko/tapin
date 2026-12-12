/**
 * Minimal Playwright doubles for adapter unit tests. No browser, no network.
 */

/**
 * @typedef {(value: unknown) => void} Handler
 */

export class FakeFrame {
  /**
   * @param {FakePage} page
   * @param {FakeFrame | null} parent
   * @param {string} [url]
   */
  constructor(page, parent, url = "about:blank") {
    this.page = page;
    this.parent = parent;
    this.currentUrl = url;
    /** @type {unknown[]} */
    this.gotos = [];
    /** True when the frame is out-of-process: it has its own CDP target/session. */
    this.oop = false;
    /** @type {FakeCdp | null} */
    this.cdp = null;
    this.detached = false; // scripted by a test: the frame left the page
    /** @type {string | null} goto() rejects with this message when set. */
    this.gotoError = null;
  }

  /** @returns {boolean} */
  isDetached() {
    return this.detached;
  }

  /** @returns {FakeFrame | null} */
  parentFrame() {
    return this.parent;
  }

  /** @returns {string} */
  url() {
    return this.currentUrl;
  }

  /**
   * @param {string} url
   * @param {Record<string, unknown>} [_options]
   * @returns {Promise<unknown>}
   */
  async goto(url, _options) {
    this.gotos.push(url);
    if (this.gotoError !== null) throw new Error(this.gotoError);
    this.currentUrl = url;
    return null;
  }

  /** Mark the frame out-of-process (cross-site iframe): it gets its own CDP session. */
  makeOutOfProcess() {
    this.oop = true;
  }
}

export class FakePage {
  constructor() {
    /** @type {Record<string, Handler[]>} */
    this.handlers = {};
    this.currentUrl = "about:blank";
    this.closed = false;
    /** @type {unknown[]} */
    this.gotos = [];
    this.main = new FakeFrame(this, null, "about:blank");
    this.keyboard = {
      /** @param {string} _text @param {Record<string, unknown>} _options @returns {Promise<void>} */
      type: async (_text, _options) => {},
      /** @param {string} _key @returns {Promise<void>} */
      press: async (_key) => {},
    };
    this.mouse = {
      /** @param {number} _dx @param {number} _dy @returns {Promise<void>} */
      wheel: async (_dx, _dy) => {},
    };
  }

  /** @param {string} event @param {Handler} handler @returns {void} */
  on(event, handler) {
    (this.handlers[event] ??= []).push(handler);
  }

  /** @param {string} event @param {unknown} value @returns {void} */
  emit(event, value) {
    for (const handler of this.handlers[event] ?? []) handler(value);
  }

  /** @returns {FakeFrame} */
  mainFrame() {
    return this.main;
  }

  /**
   * Attach a child frame (test helper): fires `frameattached` with the new frame.
   *
   * @param {string} [url]
   * @param {boolean} [oop] True when the frame is out-of-process (own CDP target).
   * @returns {FakeFrame}
   */
  attachFrame(url = "about:blank", oop = false) {
    const frame = new FakeFrame(this, this.main, url);
    if (oop) frame.makeOutOfProcess();
    this.emit("frameattached", frame);
    return frame;
  }

  /** @returns {string} */
  url() {
    return this.currentUrl;
  }

  /**
   * @param {string} url
   * @param {Record<string, unknown>} _options
   * @returns {Promise<unknown>}
   */
  async goto(url, _options) {
    this.gotos.push(url);
    this.currentUrl = url;
    return null;
  }

  /** @returns {Promise<unknown>} */
  async goBack() {
    return null;
  }

  /** @returns {Promise<Uint8Array>} */
  async screenshot() {
    return new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  }

  /** @param {unknown} _fn @param {unknown} [_arg] @returns {Promise<unknown>} */
  async evaluate(_fn, _arg) {
    return "page text";
  }

  /** @param {string} _text @param {Record<string, unknown>} _options @returns {object} */
  getByText(_text, _options) {
    return this.locator("text");
  }

  /** @param {string} _selector @returns {object} */
  locator(_selector) {
    return {
      /** @param {number} _index @returns {object} */
      nth: (_index) => this.locator(_selector),
      /** @param {Record<string, unknown>} _options @returns {Promise<void>} */
      click: async (_options) => {},
    };
  }

  /** @returns {Promise<void>} */
  async close() {
    this.closed = true;
  }
}

export class FakeContext {
  /**
   * @param {FakeBrowser} browser
   * @param {Record<string, unknown>} options
   * @param {boolean} [initialPage]
   */
  constructor(browser, options, initialPage = false) {
    this.browserRef = browser;
    this.options = options;
    /** @type {FakePage[]} */
    this.pageList = initialPage ? [new FakePage()] : [];
    /** @type {{ pattern: string, handler: (route: unknown) => Promise<void> }[]} */
    this.routes = [];
    /** @type {Record<string, Handler[]>} */
    this.handlers = {};
    /** @type {unknown[]} */
    this.cdpSessions = [];
    this.closed = false;
  }

  /**
   * @param {string} pattern
   * @param {(route: unknown) => Promise<void>} handler
   * @returns {Promise<void>}
   */
  async route(pattern, handler) {
    this.routes.push({ pattern, handler });
  }

  /** @returns {Promise<FakePage>} */
  async newPage() {
    const page = new FakePage();
    this.pageList.push(page);
    return page;
  }

  /** @returns {FakePage[]} */
  pages() {
    return this.pageList;
  }

  /** @param {string} event @param {Handler} handler @returns {void} */
  on(event, handler) {
    (this.handlers[event] ??= []).push(handler);
  }

  /** @param {string} event @param {unknown} value @returns {void} */
  emit(event, value) {
    for (const handler of this.handlers[event] ?? []) handler(value);
  }

  /** @returns {Promise<{ cookies: unknown[], origins: unknown[] }>} */
  async storageState() {
    return { cookies: [], origins: [] };
  }

  /** @returns {Promise<unknown[]>} */
  async cookies() {
    return [];
  }

  /** @returns {FakeBrowser} */
  browser() {
    return this.browserRef;
  }

  /** @returns {Promise<void>} */
  async close() {
    this.closed = true;
  }

  /**
   * @param {FakePage | FakeFrame} target Page target or (out-of-process) frame target.
   * @returns {Promise<FakeCdp>}
   */
  async newCDPSession(target) {
    if (target instanceof FakeFrame) {
      // Mirrors Playwright: a same-process frame has no session of its own.
      if (!target.oop) {
        throw new Error(
          "This frame does not have a separate CDP session, it is a part of the parent frame's session",
        );
      }
      target.cdp ??= new FakeCdp(this.pageList[0] ?? new FakePage());
      return target.cdp;
    }
    const cdp = new FakeCdp(target);
    this.cdpSessions.push(cdp);
    return cdp;
  }
}

export class FakeCdp {
  /** @param {FakePage} page */
  constructor(page) {
    this.page = page;
    /** @type {{ method: string, params?: Record<string, unknown> }[]} */
    this.sent = [];
    /** @type {Record<string, Handler[]>} */
    this.handlers = {};
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @returns {Promise<unknown>}
   */
  async send(method, params) {
    this.sent.push(params === undefined ? { method } : { method, params });
    if (method === "Page.getFrameTree") {
      return { frameTree: { frame: { id: "main-frame" } } };
    }
    return {};
  }

  /** @param {string} event @param {Handler} handler @returns {void} */
  on(event, handler) {
    (this.handlers[event] ??= []).push(handler);
  }

  /** @param {string} event @param {unknown} value @returns {void} */
  emit(event, value) {
    for (const handler of this.handlers[event] ?? []) handler(value);
  }
}

export class FakeBrowser {
  constructor() {
    /** @type {FakeContext[]} */
    this.contexts = [];
    /** @type {Record<string, unknown>[]} */
    this.launchOptions = [];
    this.closed = false;
  }

  /** @param {Record<string, unknown>} options @returns {Promise<FakeContext>} */
  async newContext(options) {
    const context = new FakeContext(this, options);
    this.contexts.push(context);
    return context;
  }

  /** @returns {Promise<void>} */
  async close() {
    this.closed = true;
  }
}

/**
 * @param {{ persistent?: boolean, failRoute?: boolean }} [options]
 */
export function createFakePlaywright(options = {}) {
  /** @type {Record<string, unknown>[]} */
  const launches = [];
  /** @type {{ dir: string, options: Record<string, unknown> }[]} */
  const persistent = [];
  /** @type {FakeBrowser | null} */
  let lastBrowser = null;
  /** @type {FakeContext | null} */
  let lastContext = null;

  const makeBrowserType = () => ({
    /** @param {Record<string, unknown>} launchOptions */
    launch: async (launchOptions) => {
      launches.push(launchOptions);
      const browser = new FakeBrowser();
      if (options.failRoute) {
        const original = browser.newContext.bind(browser);
        browser.newContext = async (contextOptions) => {
          const context = await original(contextOptions);
          context.route = async () => {
            throw new Error("route failed");
          };
          return context;
        };
      }
      lastBrowser = browser;
      return browser;
    },
    /**
     * @param {string} dir
     * @param {Record<string, unknown>} launchOptions
     */
    launchPersistentContext: async (dir, launchOptions) => {
      persistent.push({ dir, options: launchOptions });
      const browser = new FakeBrowser();
      const context = new FakeContext(browser, launchOptions, true);
      browser.contexts.push(context);
      lastBrowser = browser;
      lastContext = context;
      return context;
    },
  });

  return {
    playwright: { firefox: makeBrowserType(), chromium: makeBrowserType() },
    launches,
    persistent,
    get lastBrowser() {
      return lastBrowser;
    },
    get lastContext() {
      return lastContext;
    },
    setLastContext(/** @type {FakeContext} */ context) {
      lastContext = context;
    },
  };
}

/**
 * @param {string} url
 * @param {boolean} isMainFrame
 * @param {{ abort?: (reason?: string) => Promise<void>, continue?: () => Promise<void>, resourceType?: string, navigation?: boolean }} [outcome]
 */
export function fakeRoute(url, isMainFrame, outcome = {}) {
  const page = new FakePage();
  const resourceType = outcome.resourceType ?? (isMainFrame ? "document" : "fetch");
  const navigation = outcome.navigation ?? resourceType === "document";
  return {
    request: () => ({
      url: () => url,
      isNavigationRequest: () => navigation,
      frame: () => ({ parentFrame: () => (isMainFrame ? null : {}), url: () => url }),
      method: () => "GET",
      resourceType: () => resourceType,
      headers: () => ({ accept: "*/*", ":authority": "ignored" }),
      postData: () => null,
    }),
    abort: outcome.abort ?? (async () => {}),
    continue: outcome.continue ?? (async () => {}),
    page,
  };
}
