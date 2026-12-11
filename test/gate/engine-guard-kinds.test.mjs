/**
 * Frame-kind guard tests for the engine adapters (PLAN §4/I4, task W6b item 2).
 *
 * The route/CDP handlers must classify a request as main-frame navigation, IFRAME DOCUMENT or
 * subresource and apply the matching rule: an iframe document must be https to a public
 * host (`http:` documents are denied), while plain-http SUBRESOURCES keep the legacy rule.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createEngine } from "../../src/gate/engine/index.mjs";
import { createGuardPolicy } from "../../src/gate/guard.mjs";
import { createLogger } from "../../src/logger.mjs";
import { createFakePlaywright, fakeRoute } from "./fake-playwright.mjs";

const POLICY = createGuardPolicy({
  hostRegexes: [/^(?:[a-z0-9-]+\\.)*example\\.com$/],
  ssoHosts: ["accounts.example.net"],
});

const FINGERPRINT = {
  navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Firefox/140.0" },
  screen: { width: 1920, height: 1080 },
};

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

test("camoufox route: an iframe DOCUMENT must be https to a public host; http subresources stay allowed", async () => {
  const fake = createFakePlaywright();
  const session = await createEngine("camoufox", camoufoxDeps(fake)).launch({ guard: POLICY });
  const context = /** @type {import("./fake-playwright.mjs").FakeContext} */ (
    fake.lastBrowser?.contexts[0]
  );
  const handler = context.routes[0].handler;

  let aborted = 0;
  let continued = 0;
  const abort = async () => {
    aborted += 1;
  };
  const cont = async () => {
    continued += 1;
  };
  // frame document = navigation request in a child frame with resourceType "document"
  await handler(
    fakeRoute("http://example.com/", false, { resourceType: "document", abort, continue: cont }),
  );
  await handler(
    fakeRoute("https://public.example.org/widget", false, {
      resourceType: "document",
      abort,
      continue: cont,
    }),
  );
  await handler(
    fakeRoute("data:text/html,<p>hi</p>", false, {
      resourceType: "document",
      abort,
      continue: cont,
    }),
  );
  await handler(
    fakeRoute("blob:https://public.example.org/id", false, {
      resourceType: "document",
      abort,
      continue: cont,
    }),
  );
  await handler(
    fakeRoute("blob:http://example.com/id", false, {
      resourceType: "document",
      abort,
      continue: cont,
    }),
  );
  // a plain-http SUBRESOURCE keeps its current rule (public host => allowed)
  await handler(fakeRoute("http://example.com/app.js", false, { abort, continue: cont }));
  assert.equal(aborted, 2, "the http iframe document and the http-origin blob are blocked");
  assert.equal(continued, 4);
  await session.close();
});

test("chromium CDP: a Document request in a child frame is an iframe document", async () => {
  const fake = createFakePlaywright();
  const session = await createEngine("chromium", chromiumDeps(fake)).launch({ guard: POLICY });
  const context = /** @type {import("./fake-playwright.mjs").FakeContext} */ (
    fake.lastBrowser?.contexts[0]
  );
  const cdp = /** @type {import("./fake-playwright.mjs").FakeCdp} */ (context.cdpSessions[0]);

  cdp.emit("Fetch.requestPaused", {
    requestId: "10",
    resourceType: "Document",
    frameId: "child-frame",
    request: { url: "http://example.com/frame" },
  });
  await flush();
  assert.deepEqual(cdp.sent.at(-1), {
    method: "Fetch.failRequest",
    params: { requestId: "10", errorReason: "BlockedByClient" },
  });

  cdp.emit("Fetch.requestPaused", {
    requestId: "11",
    resourceType: "Document",
    frameId: "child-frame",
    request: { url: "https://public.example.org/widget" },
  });
  await flush();
  assert.deepEqual(cdp.sent.at(-1), {
    method: "Fetch.continueRequest",
    params: { requestId: "11" },
  });

  // a subresource keeps the http rule
  cdp.emit("Fetch.requestPaused", {
    requestId: "12",
    resourceType: "Script",
    frameId: "child-frame",
    request: { url: "http://example.com/app.js" },
  });
  await flush();
  assert.deepEqual(cdp.sent.at(-1), {
    method: "Fetch.continueRequest",
    params: { requestId: "12" },
  });
  await session.close();
});

test("chromium route: an iframe document over http is aborted, https public iframe continued", async () => {
  const fake = createFakePlaywright();
  const session = await createEngine("chromium", chromiumDeps(fake)).launch({ guard: POLICY });
  const context = /** @type {import("./fake-playwright.mjs").FakeContext} */ (
    fake.lastBrowser?.contexts[0]
  );
  const handler = context.routes[0].handler;
  let aborted = 0;
  let continued = 0;
  const abort = async () => {
    aborted += 1;
  };
  const cont = async () => {
    continued += 1;
  };
  await handler(
    fakeRoute("http://public.example.org/frame", false, {
      resourceType: "document",
      abort,
      continue: cont,
    }),
  );
  await handler(
    fakeRoute("https://public.example.org/widget", false, {
      resourceType: "document",
      abort,
      continue: cont,
    }),
  );
  assert.equal(aborted, 1);
  assert.equal(continued, 1);
  await session.close();
});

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

/** A policy whose main-frame allowlist actually matches example.com (F2 outcome-guard tests). */
const MAIN_POLICY = createGuardPolicy({
  hostRegexes: [/^(?:[a-z0-9-]+\.)*example\.com$/],
  ssoHosts: ["accounts.example.net"],
});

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
  const session = await createEngine("camoufox", deps).launch({ guard: POLICY });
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
