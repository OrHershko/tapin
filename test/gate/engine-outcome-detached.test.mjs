import assert from "node:assert/strict";
import test from "node:test";

import { createEngine } from "../../src/gate/engine/index.mjs";
import { createGuardPolicy } from "../../src/gate/guard.mjs";
import { createLogger } from "../../src/logger.mjs";
import { createFakePlaywright } from "./fake-playwright.mjs";

// A real Facebook login ended because a widget iframe was torn down while the outcome guard was
// recovering it: frame.goto() rejected ("Frame was detached") and the guard closed the ONLY page.
// A detached child frame holds no document, so the page must survive; every other failure still
// closes it (fail closed).

const POLICY = createGuardPolicy({
  hostRegexes: [/^(?:[a-z0-9-]+\.)*example\.com$/],
  ssoHosts: [],
});
const FINGERPRINT = {
  navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Firefox/140.0" },
  screen: { width: 1920, height: 1080 },
};

/**
 * @param {ReturnType<typeof createFakePlaywright>} fake
 * @param {string[]} lines
 */
function deps(fake, lines) {
  return /** @type {import("../../src/gate/engine/types.mjs").EngineDeps} */ (
    /** @type {unknown} */ ({
      playwright: fake.playwright,
      logger: createLogger({ level: "debug", sink: (line) => lines.push(line) }),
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

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** @returns {Promise<{ page: any, session: any, lines: string[] }>} */
async function launch() {
  const fake = createFakePlaywright();
  const lines = /** @type {string[]} */ ([]);
  const session = await createEngine("camoufox", deps(fake, lines)).launch({ guard: POLICY });
  const page = fake.lastBrowser?.contexts[0].pages()[0];
  return { page, session, lines };
}

test("a child frame that detaches during recovery does not close the main page", async () => {
  const { page, session, lines } = await launch();
  const child = page.attachFrame("https://public.example.org/widget");
  child.detached = true;
  child.gotoError = "frame.goto: Frame was detached";
  child.currentUrl = "https://10.0.0.5/x";
  page.emit("framenavigated", child);
  await flush();
  await flush();
  assert.equal(page.closed, false, "the main page must stay open");
  assert.ok(
    lines.some((line) => line.includes("child frame already detached")),
    "the kept page is logged at warn, not silent",
  );
  await session.close();
});

test("a child frame that is still attached but cannot be recovered closes the page", async () => {
  const { page, session } = await launch();
  const child = page.attachFrame("https://public.example.org/widget");
  child.gotoError = "frame.goto: Navigation timeout";
  child.currentUrl = "https://10.0.0.5/x";
  page.emit("framenavigated", child);
  await flush();
  await flush();
  assert.equal(page.closed, true, "an attached, unrecoverable child fails closed");
  await session.close();
});

test("a main frame that cannot be recovered still closes the page, detached or not", async () => {
  const { page, session } = await launch();
  const main = page.mainFrame();
  main.detached = true;
  main.gotoError = "frame.goto: Frame was detached";
  main.currentUrl = "https://127.0.0.1/";
  page.emit("framenavigated", main);
  await flush();
  await flush();
  assert.equal(page.closed, true, "the main frame always fails closed");
  await session.close();
});
