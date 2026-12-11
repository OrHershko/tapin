import assert from "node:assert/strict";
import test from "node:test";

import { GuardError } from "../../src/errors.mjs";
import { createEngine } from "../../src/gate/engine/index.mjs";
import { createGuardPolicy } from "../../src/gate/guard.mjs";
import { createLogger } from "../../src/logger.mjs";
import { createFakePlaywright, fakeRoute } from "./fake-playwright.mjs";

const POLICY = createGuardPolicy({
  hostRegexes: [/^(?:[a-z0-9-]+\.)*example\.com$/],
  ssoHosts: ["accounts.example.net"],
});

const FINGERPRINT = {
  navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Firefox/140.0" },
  screen: { width: 1920, height: 1080 },
};

/** @param {string[]} [warnings] */
function logger(warnings = []) {
  return createLogger({
    level: "debug",
    sink: (line) => {
      if (line.includes('"warn"')) warnings.push(line);
    },
    now: () => 1000,
  });
}

/** @param {ReturnType<typeof createFakePlaywright>} fake */
function camoufoxDeps(fake, fingerprint = FINGERPRINT) {
  return /** @type {import("../../src/gate/engine/types.mjs").EngineDeps} */ (
    /** @type {unknown} */ ({
      playwright: fake.playwright,
      logger: logger(),
      camoufox: {
        launchOptions: async (/** @type {Record<string, unknown>} */ options) => ({
          executablePath: "/fake/camoufox",
          ...options,
        }),
        generateFingerprint: () => fingerprint,
      },
    })
  );
}

/** @param {ReturnType<typeof createFakePlaywright>} fake @param {string} address */
function chromiumDeps(fake, address = "93.184.216.34") {
  return /** @type {import("../../src/gate/engine/types.mjs").EngineDeps} */ (
    /** @type {unknown} */ ({
      playwright: fake.playwright,
      logger: logger(),
      dnsLookup: async () => [{ address }],
    })
  );
}

/** @returns {Promise<void>} */
async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

test("camoufox launches with the PAC prefs, blocked workers and the stored fingerprint", async () => {
  const fake = createFakePlaywright();
  const engine = createEngine("camoufox", camoufoxDeps(fake));
  const session = await engine.launch({ guard: POLICY, fingerprint: FINGERPRINT });

  const launched = /** @type {Record<string, unknown>} */ (fake.launches[0]);
  const prefs = /** @type {Record<string, unknown>} */ (launched.firefox_user_prefs);
  assert.equal(prefs["network.proxy.type"], 2);
  assert.match(
    String(prefs["network.proxy.autoconfig_url"]),
    /^data:application\/x-ns-proxy-autoconfig,/,
  );
  assert.equal(
    prefs["network.proxy.failover_direct"],
    false,
    "a failed dead proxy must never fall back to DIRECT",
  );
  assert.equal(
    prefs["network.proxy.failover_timeout"],
    0,
    "the dead proxy is permanent for this profile",
  );
  assert.deepEqual(session.fingerprint, FINGERPRINT);
  assert.notEqual(session.fingerprint, FINGERPRINT, "the stored object is cloned");
  const context = /** @type {import("./fake-playwright.mjs").FakeContext} */ (
    fake.lastBrowser?.contexts[0]
  );
  assert.equal(context.options.serviceWorkers, "block");
  assert.equal(context.routes.length, 1);
  assert.equal(context.pages().length, 1);
  await session.close();
  assert.equal(context.closed, true);
  assert.equal(context.pages()[0].closed, true);
  assert.equal(fake.lastBrowser?.closed, true);
});

test("camoufox generates and returns a fingerprint when the profile has none", async () => {
  const fake = createFakePlaywright();
  const engine = createEngine("camoufox", camoufoxDeps(fake));
  const session = await engine.launch({ guard: POLICY });
  assert.deepEqual(session.fingerprint, FINGERPRINT);
  await session.close();
});

test("camoufox keeps going without persistence when no generator is injected", async () => {
  const fake = createFakePlaywright();
  /** @type {string[]} */
  const warnings = [];
  const deps = camoufoxDeps(fake);
  deps.camoufox = {
    launchOptions: async (/** @type {Record<string, unknown>} */ options) => options,
  };
  deps.logger = logger(warnings);
  const session = await createEngine("camoufox", deps).launch({ guard: POLICY });
  assert.equal(session.fingerprint, null);
  assert.equal(warnings.length, 1);
  await session.close();
});

test("camoufox refuses a malformed stored fingerprint instead of silently rotating", async () => {
  const fake = createFakePlaywright();
  const engine = createEngine("camoufox", camoufoxDeps(fake));
  await assert.rejects(
    engine.launch({ guard: POLICY, fingerprint: { navigator: { userAgent: "Chrome" } } }),
    /not a Firefox fingerprint/,
  );
});

test("camoufox route guard enforces main-frame and iframe rules", async () => {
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
  await handler(fakeRoute("https://example.com/", true, { abort, continue: cont }));
  await handler(fakeRoute("https://other.test/widget", false, { abort, continue: cont }));
  await handler(fakeRoute("https://127.0.0.1/", true, { abort, continue: cont }));
  await handler(fakeRoute("https://foo.local/", false, { abort, continue: cont }));
  await handler(fakeRoute("https://evil.test/", true, { abort, continue: cont }));
  assert.equal(continued, 2);
  assert.equal(aborted, 3);
  assert.equal(context.pages()[0].closed, false);
  await session.close();
});

test("camoufox closes popups but never the main page", async () => {
  const fake = createFakePlaywright();
  const session = await createEngine("camoufox", camoufoxDeps(fake)).launch({ guard: POLICY });
  const context = /** @type {import("./fake-playwright.mjs").FakeContext} */ (
    fake.lastBrowser?.contexts[0]
  );
  const main = context.pages()[0];
  const popup = await context.newPage();
  context.emit("page", main);
  await flush();
  assert.equal(main.closed, false);
  context.emit("page", popup);
  await flush();
  assert.equal(popup.closed, true);
  await session.close();
});

test("camoufox exposes request metadata without header or body values", async () => {
  const fake = createFakePlaywright();
  const session = await createEngine("camoufox", camoufoxDeps(fake)).launch({ guard: POLICY });
  const page = /** @type {import("./fake-playwright.mjs").FakePage} */ (
    fake.lastBrowser?.contexts[0].pages()[0]
  );
  /** @type {import("../../src/gate/engine/types.mjs").RequestInfo[]} */
  const captured = [];
  session.onRequest((request) => captured.push(request));
  page.emit("request", {
    url: () => "https://example.com/api?token=secret",
    method: () => "POST",
    resourceType: () => "xhr",
    headers: () => ({
      accept: "application/json",
      authorization: "Bearer secret",
      ":authority": "x",
    }),
    postData: () => JSON.stringify({ password: "secret", name: "n" }),
  });
  assert.deepEqual(captured, [
    {
      url: "https://example.com/api",
      queryKeys: ["token"],
      method: "POST",
      resourceType: "xhr",
      headerNames: ["accept", "authorization"],
      bodyKeys: ["password", "name"],
    },
  ]);
  assert.equal(JSON.stringify(captured).includes("Bearer secret"), false);
  await session.close();
});

test("camoufox navigation methods go through the guard and the page API", async () => {
  const fake = createFakePlaywright();
  const session = await createEngine("camoufox", camoufoxDeps(fake)).launch({ guard: POLICY });
  const page = /** @type {import("./fake-playwright.mjs").FakePage} */ (
    fake.lastBrowser?.contexts[0].pages()[0]
  );
  await session.goto("https://example.com/");
  assert.deepEqual(page.gotos, ["https://example.com/"]);
  await assert.rejects(session.goto("https://127.0.0.1/"), GuardError);
  assert.deepEqual(page.gotos, ["https://example.com/"]);
  await session.click("Sign in", { text: true });
  await session.type("abc", { selector: "#x", clear: true });
  await session.press("Enter");
  await session.scroll(0, 10);
  assert.equal(session.currentUrl(), "https://example.com/");
  assert.equal((await session.screenshot()).length, 4);
  assert.equal(await session.text(), "page text");
  await session.back();
  await session.close();
});

test("camoufox closes the browser when guard installation fails", async () => {
  const fake = createFakePlaywright({ failRoute: true });
  const engine = createEngine("camoufox", camoufoxDeps(fake));
  await assert.rejects(engine.launch({ guard: POLICY }), /route failed/);
  assert.equal(fake.lastBrowser?.closed, true);
});

test("chromium launches sandboxed over a pipe with service workers blocked", async () => {
  const fake = createFakePlaywright();
  const engine = createEngine("chromium", chromiumDeps(fake));
  const session = await engine.launch({ guard: POLICY });
  const launched = /** @type {Record<string, unknown>} */ (fake.launches[0]);
  assert.equal(launched.chromiumSandbox, true);
  const args = /** @type {string[]} */ (launched.args);
  assert.equal(args.includes("--no-sandbox"), false);
  assert.equal(
    args.some((arg) => arg.startsWith("--remote-debugging")),
    false,
    "no debugging port/pipe flag may be passed: Playwright owns the pipe transport",
  );
  const context = /** @type {import("./fake-playwright.mjs").FakeContext} */ (
    fake.lastBrowser?.contexts[0]
  );
  assert.equal(context.options.serviceWorkers, "block");
  assert.equal(context.routes.length, 1);
  const cdp = /** @type {import("./fake-playwright.mjs").FakeCdp} */ (context.cdpSessions[0]);
  assert.equal(cdp.sent.filter((entry) => entry.method === "Page.getFrameTree").length, 1);
  assert.ok(cdp.sent.some((entry) => entry.method === "Fetch.enable"));
  await session.close();
  assert.equal(context.closed, true);
  assert.equal(fake.lastBrowser?.closed, true);
});

test("chromium CDP handler blocks redirect hops to private addresses", async () => {
  const fake = createFakePlaywright();
  const session = await createEngine("chromium", chromiumDeps(fake)).launch({ guard: POLICY });
  const context = /** @type {import("./fake-playwright.mjs").FakeContext} */ (
    fake.lastBrowser?.contexts[0]
  );
  const cdp = /** @type {import("./fake-playwright.mjs").FakeCdp} */ (context.cdpSessions[0]);

  cdp.emit("Fetch.requestPaused", {
    requestId: "1",
    resourceType: "Document",
    frameId: "main-frame",
    request: { url: "https://127.0.0.1/redirected" },
    redirectedRequestId: "0",
  });
  await flush();
  assert.deepEqual(cdp.sent.at(-1), {
    method: "Fetch.failRequest",
    params: { requestId: "1", errorReason: "BlockedByClient" },
  });

  cdp.emit("Fetch.requestPaused", {
    requestId: "2",
    resourceType: "Document",
    frameId: "main-frame",
    request: { url: "https://example.com/ok" },
  });
  await flush();
  assert.deepEqual(cdp.sent.at(-1), {
    method: "Fetch.continueRequest",
    params: { requestId: "2" },
  });
  assert.equal(cdp.sent.filter((entry) => entry.method === "Page.getFrameTree").length, 1);
  await session.close();
});

test("chromium route resolves names and blocks private answers", async () => {
  const fake = createFakePlaywright();
  const session = await createEngine("chromium", chromiumDeps(fake, "10.0.0.7")).launch({
    guard: createGuardPolicy({ hostRegexes: [/^.*$/] }),
  });
  const context = /** @type {import("./fake-playwright.mjs").FakeContext} */ (
    fake.lastBrowser?.contexts[0]
  );
  let aborted = 0;
  let continued = 0;
  await context.routes[0].handler(
    fakeRoute("https://tunnel.test/x", false, {
      abort: async () => {
        aborted += 1;
      },
      continue: async () => {
        continued += 1;
      },
    }),
  );
  assert.equal(aborted, 1);
  assert.equal(continued, 0);
  await session.close();
});

test("chromium goto checks the policy and propagates page failures", async () => {
  const fake = createFakePlaywright();
  const session = await createEngine("chromium", chromiumDeps(fake)).launch({ guard: POLICY });
  const page = /** @type {import("./fake-playwright.mjs").FakePage} */ (
    fake.lastBrowser?.contexts[0].pages()[0]
  );
  await session.goto("https://example.com/");
  assert.deepEqual(page.gotos, ["https://example.com/"]);
  await assert.rejects(session.goto("http://example.com/"), GuardError);
  await assert.rejects(session.goto("https://localhost/"), GuardError);
  await session.close();
});
