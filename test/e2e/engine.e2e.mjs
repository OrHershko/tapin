/**
 * Manual end-to-end smoke test for the real browser engines.
 *
 * Run only on a machine with the browsers already installed:
 *
 *   TAPIN_E2E=1 node test/e2e/engine.e2e.mjs camoufox
 *   TAPIN_E2E=1 node test/e2e/engine.e2e.mjs chromium
 *
 * This script never downloads browsers. It starts a loopback HTTP server and checks
 * that the engine guard refuses loopback, a real redirect hop to a private IP, popups
 * and a service-worker registration. It is deliberately outside the `*.test.mjs` glob
 * so `npm test` stays browser-free.
 */

import assert from "node:assert/strict";
import http from "node:http";

import * as camoufoxModule from "camoufox-js";
import { generateFingerprint } from "camoufox-js/dist/fingerprints.js";
import { chromium, firefox } from "playwright-core";

import { createEngine } from "../../src/gate/engine/index.mjs";
import { createGuardPolicy } from "../../src/gate/guard.mjs";

// camoufox-js would otherwise try to install a browser; the controller provides them.
process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD ??= "1";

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

/** @returns {Promise<{ server: import("node:http").Server, hits: string[], base: string }>} */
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
  return { server, hits, base: `http://127.0.0.1:${address.port}` };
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
  assert.notEqual(new URL(page.url()).hostname, "127.0.0.1", "page must not land on loopback");
  console.log(`PASS redirect hop to a private IP blocked (${result.slice(0, 60)})`);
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
      "navigator.serviceWorker.register('/sw.js').then(() => 'registered', (e) => 'rejected: ' + e.message)",
    ),
  );
  assert.match(result, /^rejected:/, "service-worker registration must be rejected");
  assert.equal(page.context().serviceWorkers().length, 0, "no service worker may start");
  console.log("PASS service-worker registration rejected");
}

/** @param {string} name */
async function run(name) {
  if (name !== "camoufox" && name !== "chromium") {
    throw new TypeError(`engine must be camoufox or chromium, got ${name}`);
  }
  const { server, hits, base } = await startServer();
  const policy = createGuardPolicy({ hostRegexes: [/^example\.com$/] });
  const session = await makeEngine(name).launch({ guard: policy, headless: true });
  const page = /** @type {import("playwright-core").Page} */ (session.page);
  try {
    await checkLoopback(session, hits, base);
    await checkRedirect(page, hits, base);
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
