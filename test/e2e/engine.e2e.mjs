/**
 * Manual end-to-end smoke test for the real browser engines.
 *
 * Run only on a machine with the browsers already installed:
 *
 *   TAPIN_E2E=1 node test/e2e/engine.e2e.mjs camoufox
 *   TAPIN_E2E=1 node test/e2e/engine.e2e.mjs chromium
 *
 * This script never downloads browsers. It starts a loopback HTTP server and checks
 * that the engine guard refuses loopback, a real redirect hop to a private IP, repeated
 * requests to a hostname that resolves to loopback (Firefox proxy failover, fired twice),
 * the iframe-document rule (http iframe documents blocked twice, https public iframe
 * allowed), popups and a service-worker registration. It is deliberately outside the
 * `*.test.mjs` glob so `npm test` stays browser-free.
 */

import assert from "node:assert/strict";
import http from "node:http";

import { chromium, firefox } from "playwright-core";

import { createEngine } from "../../src/gate/engine/index.mjs";
import { createGuardPolicy } from "../../src/gate/guard.mjs";

// camoufox-js would otherwise try to install a browser; the controller provides them.
process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD ??= "1";

// `camoufox-js` is an optional dependency. Build the specifiers at runtime so eslint/tsc
// stay green on a Windows `npm ci` where the optional native package was skipped.
const CAMOUFOX = "camoufox-js";
const camoufoxModule = /** @type {Record<string, unknown>} */ (await import(CAMOUFOX));
const fingerprints =
  /** @type {{ generateFingerprint: (window?: unknown, config?: Record<string, unknown>) => import("../../src/gate/engine/types.mjs").Fingerprint }} */ (
    await import(`${CAMOUFOX}/dist/fingerprints.js`)
  );
const generateFingerprint = fingerprints.generateFingerprint;

/** @param {number} ms @returns {Promise<void>} */
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** @param {string} name @returns {import("../../src/gate/engine/types.mjs").Engine} */
function makeEngine(name) {
  const deps = {
    playwright: { chromium, firefox },
    camoufox: { ...camoufoxModule, generateFingerprint },
  };
  return createEngine(
    name,
    /** @type {import("../../src/gate/engine/types.mjs").EngineDeps} */ (
      /** @type {unknown} */ (deps)
    ),
  );
}

/** @returns {Promise<{ server: import("node:http").Server, hits: string[], base: string, port: number }>} */
async function startServer() {
  /** @type {string[]} */
  const hits = [];
  const server = http.createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    hits.push(path);
    if (path === "/redirect") {
      res.writeHead(302, { location: "/redirect-target" });
      res.end();
      return;
    }
    if (path === "/sw.js") {
      res.writeHead(200, { "content-type": "application/javascript" });
      res.end("self.addEventListener('install', () => {});");
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>tapin e2e</title><p>loopback</p>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no loopback port");
  return {
    server,
    hits,
    base: `http://127.0.0.1:${address.port}`,
    port: address.port,
  };
}

/**
 * @param {import("../../src/gate/engine/types.mjs").Session} session
 * @param {string[]} hits
 * @param {string} base
 */
async function checkLoopback(session, hits, base) {
  const result = await session.goto(`${base}/`).then(
    () => "loaded",
    (error) => String(error),
  );
  assert.notEqual(result, "loaded", "session.goto must refuse loopback");
  assert.equal(hits.length, 0, "loopback must be blocked before the server is hit");
  console.log("PASS loopback navigation blocked before the network");
}

/**
 * A public hostname whose DNS answer is loopback must stay blocked on the second request
 * too. Firefox marks a failing proxy as down; with `network.proxy.failover_direct` left at
 * its default (true) a later request goes DIRECT and reaches the local server. The request
 * here is a SUBRESOURCE (an <img>): plain-http iframe DOCUMENTS are denied by the
 * frame-document rule before the PAC is even consulted, so the PAC failover is the layer
 * under test. Fired twice: the server must see zero requests both times.
 *
 * @param {import("playwright-core").Page} page
 * @param {string[]} hits
 * @param {number} port
 */
async function checkRepeatedLoopback(page, hits, port) {
  const target = `http://foo.traefik.me:${port}/repeat`;
  const before = hits.length;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await page.setContent(`<!doctype html><img src="${target}">`);
    await wait(500);
  }
  assert.equal(hits.length, before, "both requests must be blocked before the server is hit");
  console.log("PASS repeated DNS-to-loopback subresource requests blocked (server saw zero)");
}

/**
 * The iframe-document rule (PLAN I4, W6b item 2) in a real browser, with the two-request
 * rule: an iframe to an http URL is a document navigation in a child frame and must be
 * denied even though the host is public (foo.traefik.me is a public name that resolves to
 * 127.0.0.1). Fired twice; the server must see zero requests and the guard must abort both.
 * An iframe to an https public host is NOT restricted to the selected sites and must not be
 * aborted by the guard.
 *
 * @param {import("playwright-core").Page} page
 * @param {string[]} hits
 * @param {number} port
 * @param {{ url: string, error: string }[]} failures
 */
async function checkIframeRule(page, hits, port, failures) {
  const target = `http://foo.traefik.me:${port}/iframe-http`;
  const before = hits.length;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await page.setContent(`<!doctype html><iframe src="${target}"></iframe>`);
    await wait(500);
  }
  assert.equal(
    hits.length,
    before,
    "the http iframe document must be blocked before the server is hit (two requests, zero hits)",
  );
  // A guard abort surfaces as net::ERR_BLOCKED_BY_CLIENT in Chromium and NS_ERROR_FAILURE in
  // Firefox; either way both iframe requests must have failed (they would otherwise reach
  // the loopback server, since foo.traefik.me resolves to 127.0.0.1).
  const aborted = failures.filter((entry) => entry.url.includes("/iframe-http"));
  assert.equal(aborted.length, 2, "both iframe requests must fail (blocked by the guard)");
  console.log("PASS http iframe documents blocked twice (server saw zero, both failed)");

  const httpsTarget = "https://example.com/widget";
  await page.setContent(`<!doctype html><iframe src="${httpsTarget}"></iframe>`);
  await wait(1000);
  assert.equal(
    failures.some(
      (entry) =>
        entry.url === httpsTarget &&
        (entry.error.includes("blockedbyclient") || entry.error === "NS_ERROR_FAILURE"),
    ),
    false,
    "an https iframe to a public host must not be blocked by the guard",
  );
  console.log("PASS https iframe to a public host not blocked by the guard");
}

/**
 * @param {import("playwright-core").Page} page
 * @param {string[]} hits
 * @param {string} base
 */
async function checkRedirect(page, hits, base) {
  await page.route("https://example.com/redirect", async (route) => {
    await route.fulfill({
      status: 302,
      headers: { location: `${base}/redirect-target` },
      body: "",
    });
  });
  const result = await page
    .goto("https://example.com/redirect", { waitUntil: "domcontentloaded", timeout: 10000 })
    .then(
      () => "loaded",
      (error) => String(error),
    );
  await wait(500);
  assert.equal(hits.includes("/redirect-target"), false, "redirect hop must be blocked");
  // The blocked navigation leaves an error page that CARRIES the attempted URL, so
  // page.url() alone is not evidence of a load: assert on what actually matters — the
  // server saw no request and no loopback content is in the document.
  const bodyText = await page
    .evaluate("document.body ? document.body.innerText : ''")
    .catch(() => "");
  assert.equal(
    String(bodyText).includes("loopback"),
    false,
    "the loopback page must never load (goto outcome: " + result.slice(0, 60) + ")",
  );
  console.log(`PASS redirect hop to a private IP blocked (${result.slice(0, 60)})`);
}

/**
 * F2: Playwright calls a route handler only for the FIRST url of a redirect chain (the
 * routing NOTE in playwright-core's Page typings) and the Camoufox PAC diverts only
 * private targets, so a 302 from an allowed page to a public-but-forbidden destination —
 * plain http, or an unselected public https host — would otherwise become the main frame's
 * final URL. The engine's framenavigated outcome guard must re-evaluate the destination and
 * navigate back to the last allowed page.
 *
 * @param {import("playwright-core").Page} page
 */
async function checkRedirectDestination(page) {
  await page.route("https://example.com/home", (route) =>
    route.fulfill({
      status: 200,
      headers: { "content-type": "text/html" },
      body: "<!doctype html><title>home</title><p>home</p>",
    }),
  );
  await page.goto("https://example.com/home", { waitUntil: "domcontentloaded", timeout: 10000 });
  assert.equal(page.url(), "https://example.com/home");

  const cases = [
    { first: "https://example.com/to-http", location: "http://neverssl.com/" },
    { first: "https://example.com/to-other", location: "https://example.org/" },
  ];
  for (const { first, location } of cases) {
    await page.route(first, (route) =>
      route.fulfill({ status: 302, headers: { location }, body: "" }),
    );
    await page
      .goto(first, { waitUntil: "domcontentloaded", timeout: 15000 })
      .catch(() => "navigation error");
    await wait(1500);
    assert.notEqual(
      page.url(),
      location,
      `the redirect destination ${location} must never be the final main-frame URL (page.url()=${page.url()})`,
    );
    assert.equal(
      page.url(),
      "https://example.com/home",
      "the outcome guard must bring the main frame back to the last allowed page",
    );
  }
  console.log("PASS redirect destinations re-checked on the navigation outcome (F2)");
}

/**
 * @param {import("playwright-core").Page} page
 * @param {string[]} hits
 * @param {string} base
 */
async function checkPopup(page, hits, base) {
  await page.setContent(
    `<script>window.open(${JSON.stringify(`${base}/popup`)}, "_blank");</script>`,
  );
  await wait(500);
  assert.equal(page.context().pages().length, 1, "popup must be closed");
  assert.equal(hits.includes("/popup"), false, "popup request must be blocked");
  console.log("PASS popup closed and its loopback request blocked");
}

/** @param {import("playwright-core").Page} page */
async function checkServiceWorker(page) {
  await page.route("https://example.com/sw-test", async (route) => {
    await route.fulfill({
      status: 200,
      headers: { "content-type": "text/html" },
      body: "<!doctype html><title>sw-test</title>",
    });
  });
  await page.goto("https://example.com/sw-test", { waitUntil: "domcontentloaded" });
  const result = String(
    await page.evaluate(
      "navigator.serviceWorker.register('/sw.js').then(" +
        "async () => 'registrations=' + (await navigator.serviceWorker.getRegistrations()).length, " +
        "(e) => 'rejected: ' + e.message)",
    ),
  );
  // With serviceWorkers: "block" no worker may start. Chromium rejects register(); Firefox
  // 152 resolves the promise but records zero registrations — assert the invariant, not
  // the promise outcome.
  if (!result.startsWith("rejected:")) {
    assert.equal(result, "registrations=0", `no registration may persist (got ${result})`);
  }
  await wait(500);
  assert.equal(page.context().serviceWorkers().length, 0, "no service worker may start");
  console.log(`PASS service-worker registration blocked (${result})`);
}

/** @param {string} name */
async function run(name) {
  if (name !== "camoufox" && name !== "chromium") {
    throw new TypeError(`engine must be camoufox or chromium, got ${name}`);
  }
  const { server, hits, base, port } = await startServer();
  const policy = createGuardPolicy({ hostRegexes: [/^example\.com$/] });
  const session = await makeEngine(name).launch({ guard: policy, headless: true });
  const page = /** @type {import("playwright-core").Page} */ (session.page);
  try {
    console.log(`browser: ${await page.evaluate("navigator.userAgent")}`);
    /** @type {{ url: string, error: string }[]} */
    const failures = [];
    page.on("requestfailed", (request) => {
      failures.push({ url: request.url(), error: request.failure()?.errorText ?? "" });
    });
    await checkLoopback(session, hits, base);
    await checkRepeatedLoopback(page, hits, port);
    await checkIframeRule(page, hits, port, failures);
    await checkRedirect(page, hits, base);
    await checkRedirectDestination(page);
    await checkPopup(page, hits, base);
    await checkServiceWorker(page);
  } finally {
    await session.close();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  }
}

const name = process.argv[2] ?? "";
if (process.env.TAPIN_E2E !== "1") {
  console.error("refusing to run: set TAPIN_E2E=1 and name camoufox or chromium");
  process.exitCode = 2;
} else if (name !== "camoufox" && name !== "chromium") {
  console.error("usage: TAPIN_E2E=1 node test/e2e/engine.e2e.mjs camoufox|chromium");
  process.exitCode = 2;
} else {
  try {
    await run(name);
  } catch (error) {
    console.error("E2E FAILED:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
