/**
 * Frame-kind guard tests for the engine adapters (PLAN §4/I4, task W6b item 2).
 *
 * The route/CDP handlers must classify a request as main-frame navigation, IFRAME DOCUMENT or
 * subresource and apply the matching rule: an iframe document must be https to a public
 * host (`http:` documents are denied), while plain-http SUBRESOURCES keep the subresource rule.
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
