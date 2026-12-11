/**
 * Outcome-guard tests for the engine adapters (PLAN §4/I4; review findings F2 and F3).
 *
 * F2 (Camoufox): Playwright calls a route handler only for the FIRST url of a redirect
 * chain, so the engine re-evaluates the FINAL url of every frame on `framenavigated` and
 * navigates a violating frame back to a safe document.
 * F3 (Chromium): out-of-process iframes are separate CDP targets, so every frame that
 * attaches or navigates also gets `Fetch` enabled on its own session (`cdp.mjs`).
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createEngine } from "../../src/gate/engine/index.mjs";
import { createGuardPolicy } from "../../src/gate/guard.mjs";
import { createLogger } from "../../src/logger.mjs";
import { createFakePlaywright } from "./fake-playwright.mjs";

const FINGERPRINT = {
  navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Firefox/140.0" },
  screen: { width: 1920, height: 1080 },
};

/** A policy whose main-frame allowlist actually matches example.com. */
const MAIN_POLICY = createGuardPolicy({
  hostRegexes: [/^(?:[a-z0-9-]+\.)*example\.com$/],
  ssoHosts: ["accounts.example.net"],
});

/** @param {ReturnType<typeof createFakePlaywright>} fake */
function camoufoxDeps(fake) {
  return /** @type {import("../../src/gate/engine/types.mjs").EngineDeps} */ (
    /** @type {unknown} */ ({
      playwright: fake.playwright,
      logger: createLogger({ level: "debug", sink: () => {} }),
      camoufox: {
        launchOptions: async (/** @type {Record<string, unknown>} */ options) => ({
          executablePath: "/fake/camoufox",
          ...options,
        }),
        generateFingerprint: () => FINGERPRINT,
      },
    })
  );
}

/** @param {ReturnType<typeof createFakePlaywright>} fake @param {string} address */
function chromiumDeps(fake, address = "93.184.216.34") {
  return /** @type {import("../../src/gate/engine/types.mjs").EngineDeps} */ (
    /** @type {unknown} */ ({
      playwright: fake.playwright,
      logger: createLogger({ level: "debug", sink: () => {} }),
      dnsLookup: async () => [{ address }],
    })
  );
}

/** @returns {Promise<void>} */
async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

/**
 * Emit a `framenavigated` event for a frame with a final URL, as the browser does after a
 * redirect chain commits.
 *
 * @param {import("./fake-playwright.mjs").FakePage} page
 * @param {import("./fake-playwright.mjs").FakeFrame} frame
 * @param {string} url
 * @returns {void}
 */
function navigateTo(page, frame, url) {
  frame.currentUrl = url;
  page.emit("framenavigated", frame);
}

test("camoufox framenavigated outcome guard re-checks the FINAL url of every frame (redirect hops, F2)", async () => {
  const fake = createFakePlaywright();
  const session = await createEngine("camoufox", camoufoxDeps(fake)).launch({ guard: MAIN_POLICY });
  const page = /** @type {import("./fake-playwright.mjs").FakePage} */ (
    fake.lastBrowser?.contexts[0].pages()[0]
  );
  const main = page.mainFrame();

  // allowed main-frame navigation: remembered as the last allowed page, no recovery
  navigateTo(page, main, "https://example.com/home");
  await flush();
  assert.deepEqual(main.gotos, []);

  // redirect-hop destinations the route guard never saw: each must be recovered
  const mainViolations = [
    "http://neverssl.com/", // plain-http public host: main frame must be https
    "https://example.org/", // public https but not a selected/SSO host
    "https://127.0.0.1/", // private
    "data:text/html,<p>x</p>", // non-network scheme
  ];
  for (const url of mainViolations) {
    main.currentUrl = url;
    page.emit("framenavigated", main);
    await flush();
    assert.equal(
      main.gotos.at(-1),
      "https://example.com/home",
      `${url} must recover to the last allowed page`,
    );
  }
  // a violation of a url the guard already recovered from goes to about:blank (no loop)
  navigateTo(page, main, "https://127.0.0.1/");
  await flush();
  navigateTo(page, main, "https://127.0.0.1/");
  await flush();
  assert.equal(main.gotos.at(-1), "about:blank", "a repeated violation must not loop the recovery");

  // about:blank (initial document) stays allowed and does not move the last allowed page
  navigateTo(page, main, "about:blank");
  await flush();
  assert.equal(main.gotos.at(-1), "about:blank");

  // child frames: https public widget allowed; http document, private and data: recovered to about:blank
  const child = page.attachFrame("https://public.example.org/widget");
  navigateTo(page, child, "https://public.example.org/widget");
  await flush();
  assert.deepEqual(child.gotos, []);
  for (const url of [
    "http://public.example.org/frame",
    "https://10.0.0.5/x",
    "data:text/html,<p>y</p>",
  ]) {
    navigateTo(page, child, url);
    await flush();
    assert.equal(child.gotos.at(-1), "about:blank", `${url} must be stopped in the child frame`);
  }
  await session.close();
});

test("camoufox outcome guard logs the reason without the query string", async () => {
  const fake = createFakePlaywright();
  /** @type {string[]} */
  const lines = [];
  const deps = camoufoxDeps(fake);
  deps.logger = createLogger({
    level: "debug",
    sink: (line) => {
      lines.push(line);
    },
  });
  const session = await createEngine("camoufox", deps).launch({ guard: MAIN_POLICY });
  const page = /** @type {import("./fake-playwright.mjs").FakePage} */ (
    fake.lastBrowser?.contexts[0].pages()[0]
  );
  navigateTo(page, page.mainFrame(), "https://evil.test/hop?code=12345");
  await flush();
  const blocked = lines.filter((line) => line.includes("browser request blocked"));
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].includes("code=12345"), false, "the query must not be logged");
  assert.equal(blocked[0].includes("host-not-allowed"), true, "the reason is logged");
  await session.close();
});

/** @typedef {{ session: import("../../src/gate/engine/types.mjs").Session, fake: ReturnType<typeof createFakePlaywright>, context: import("./fake-playwright.mjs").FakeContext, page: import("./fake-playwright.mjs").FakePage, pageCdp: import("./fake-playwright.mjs").FakeCdp }} ChromiumHandles */

/** Launch chromium with fakes and return the handles the F3 tests need. @returns {Promise<ChromiumHandles>} */
async function launchChromium() {
  const fake = createFakePlaywright();
  const session = await createEngine("chromium", chromiumDeps(fake)).launch({ guard: MAIN_POLICY });
  const context = /** @type {import("./fake-playwright.mjs").FakeContext} */ (
    fake.lastBrowser?.contexts[0]
  );
  const page = /** @type {import("./fake-playwright.mjs").FakePage} */ (context.pages()[0]);
  const pageCdp = /** @type {import("./fake-playwright.mjs").FakeCdp} */ (context.cdpSessions[0]);
  return { session, fake, context, page, pageCdp };
}

test("chromium CDP wiring: an out-of-process iframe target gets exactly one Fetch guard (F3)", async () => {
  const { session, context, page } = await launchChromium();
  assert.equal(context.cdpSessions.length, 1, "only the page target has a session at launch");

  // a same-process frame has no own session (newCDPSession throws); the page session covers it
  const inline = page.attachFrame("https://example.com/inline");
  page.emit("framenavigated", inline);
  await flush();
  assert.equal(context.cdpSessions.length, 1, "no extra session for a same-process frame");

  // a cross-site frame goes out-of-process: its own target gets Fetch.enable exactly once
  const oop = page.attachFrame("https://widget.example.org/", true);
  oop.currentUrl = "https://widget.example.org/frame";
  page.emit("framenavigated", oop);
  await flush();
  const child = /** @type {import("./fake-playwright.mjs").FakeCdp | null} */ (oop.cdp);
  assert.ok(child, "the out-of-process frame got its own CDP session");
  assert.equal(
    child.sent.filter((entry) => entry.method === "Fetch.enable").length,
    1,
    "Fetch enabled exactly once on the child target",
  );
  assert.equal(context.cdpSessions.length, 1, "the page session list is unchanged");

  // re-navigation of the same frame must not enable Fetch twice
  page.emit("framenavigated", oop);
  await flush();
  assert.equal(child.sent.filter((entry) => entry.method === "Fetch.enable").length, 1);
  await session.close();
});

/**
 * Emit a paused Document request on a CDP session, optionally as a redirect hop.
 *
 * @param {import("./fake-playwright.mjs").FakeCdp} cdp
 * @param {string} requestId
 * @param {string} url
 * @param {boolean} [redirected]
 * @param {string} [frameId]
 * @returns {void}
 */
function pauseDocument(cdp, requestId, url, redirected = false, frameId = "frame") {
  cdp.emit("Fetch.requestPaused", {
    requestId,
    resourceType: "Document",
    frameId,
    request: { url },
    ...(redirected ? { redirectedRequestId: `${requestId}-prev` } : {}),
  });
}

/**
 * @param {import("./fake-playwright.mjs").FakeCdp} cdp
 * @param {string} requestId
 * @param {"Fetch.continueRequest" | "Fetch.failRequest"} method
 * @returns {void}
 */
function assertLastSent(cdp, requestId, method) {
  assert.deepEqual(cdp.sent.at(-1), {
    method,
    params:
      method === "Fetch.continueRequest"
        ? { requestId }
        : { requestId, errorReason: "BlockedByClient" },
  });
}

test("chromium CDP child target: redirect hops in an OOPIF are decided with the iframe rule (F3)", async () => {
  const { session, page, pageCdp } = await launchChromium();
  const oop = page.attachFrame("https://widget.example.org/", true);
  oop.currentUrl = "https://widget.example.org/frame";
  page.emit("framenavigated", oop);
  await flush();
  const child = /** @type {import("./fake-playwright.mjs").FakeCdp} */ (oop.cdp);

  // a redirect hop inside the OOPIF to a private address is failed on the CHILD session
  pauseDocument(child, "c1", "https://192.168.1.1/redirected", true);
  await flush();
  assertLastSent(child, "c1", "Fetch.failRequest");

  // an http iframe document inside the OOPIF is denied (iframe rule), on the child session
  pauseDocument(child, "c2", "http://widget.example.org/frame");
  await flush();
  assertLastSent(child, "c2", "Fetch.failRequest");

  // an https public iframe document (NOT a selected host) is allowed in the child target
  pauseDocument(child, "c3", "https://widget.example.org/ok");
  await flush();
  assertLastSent(child, "c3", "Fetch.continueRequest");

  // the same url as a MAIN-frame hop in the page session is blocked: the allowlist applies there
  pauseDocument(pageCdp, "p1", "https://widget.example.org/ok", false, "main-frame");
  await flush();
  assertLastSent(pageCdp, "p1", "Fetch.failRequest");
  await session.close();
});
