import assert from "node:assert/strict";
import test from "node:test";

import { MAX_REQLOG_ENTRIES, createCredentialAccess } from "../../src/gate/credential-access.mjs";
import { createScriptedPage, SITES_DIR } from "./support.mjs";
import { loadSitesDir } from "../../src/sites/registry.mjs";
import {
  pageHandle,
  pageTitle,
  probeInPage,
  replayInPage,
  storageInPage,
  tapAt,
} from "../../src/gate/page.mjs";

const registry = loadSitesDir(SITES_DIR);

/**
 * @param {object} [options]
 * @param {boolean} [options.enabled]
 * @param {string[]} [options.selected]
 * @param {string} [options.startSite]
 * @param {() => boolean} [options.shouldRecord]
 * @returns {{ access: import("../../src/gate/credential-access.mjs").CredentialAccess, emit: (request: import("../../src/gate/engine/types.mjs").RequestInfo) => void, unsubscribed: () => boolean }}
 */
function scope(options = {}) {
  const listeners = new Set();
  let unsubscribed = false;
  const session = /** @type {import("../../src/gate/engine/types.mjs").Session} */ ({
    engine: "fake",
    fingerprint: null,
    goto: async () => {},
    back: async () => {},
    screenshot: async () => Buffer.alloc(0),
    text: async () => "",
    click: async () => {},
    type: async () => {},
    press: async () => {},
    scroll: async () => {},
    currentUrl: () => "about:blank",
    storageState: async () => ({ cookies: [], origins: [] }),
    cookies: async () => [],
    onRequest: (callback) => {
      listeners.add(callback);
      return () => {
        unsubscribed = true;
        listeners.delete(callback);
      };
    },
    close: async () => {},
  });
  const access = createCredentialAccess({
    registry,
    selected: options.selected ?? ["alpha", "beta"],
    startSite: options.startSite ?? "alpha",
    session,
    enabled: options.enabled ?? true,
    now: () => 1_700_000_000_000,
    shouldRecord: options.shouldRecord,
  });
  return {
    access,
    emit: (request) => {
      for (const listener of listeners) listener(request);
    },
    unsubscribed: () => unsubscribed,
  };
}

/** @param {string} url @param {string} [method] @returns {import("../../src/gate/engine/types.mjs").RequestInfo} */
function info(url, method = "GET") {
  return {
    url,
    queryKeys: ["q"],
    method,
    resourceType: "xhr",
    headerNames: ["accept", "authorization", "cookie"],
    bodyKeys: ["password"],
  };
}

test("scope is one site: startSite when selected, else the first selected", () => {
  const first = scope();
  assert.equal(first.access.agentSite, "alpha");
  assert.equal(first.access.cookieAllowed(".example.com"), true);
  assert.equal(first.access.cookieAllowed("login.example.org"), false, "example.org is not alpha");
  assert.equal(first.access.cookieAllowed("beta.test"), false);
  assert.equal(first.access.urlAllowed("https://www.example.com/api?x=1"), true);
  assert.equal(first.access.urlAllowed("https://cdn.example-cdn.com/a"), true);
  assert.equal(first.access.urlAllowed("https://beta.test/api"), false);
  assert.equal(first.access.urlAllowed("http://www.example.com/"), false);
  assert.equal(first.access.urlAllowed("not a url"), false);

  const fallback = scope({ startSite: "gamma", selected: ["beta"] });
  assert.equal(fallback.access.agentSite, "beta");
  const empty = scope({ selected: [] });
  assert.equal(empty.access.agentSite, null);
  assert.equal(empty.access.cookieAllowed("example.com"), false);
  assert.equal(empty.access.urlAllowed("https://example.com"), false);
});

test("reqlog keeps metadata only, filters by scope, honours n/grep and the 300 cap", () => {
  const { access, emit } = scope();
  emit(info("https://www.example.com/api/users?q=secret"));
  emit(info("https://beta.test/api", "POST"));
  assert.equal(access.size, 1, "unscoped request rejected");
  const entries = access.query({});
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0], {
    at: new Date(1_700_000_000_000).toISOString(),
    url: "https://www.example.com/api/users?q=secret",
    queryKeys: ["q"],
    method: "GET",
    resourceType: "xhr",
    headerNames: ["accept", "authorization", "cookie"],
    bodyKeys: ["password"],
  });
  assert.equal("headers" in entries[0], false, "no header values");
  assert.equal("body" in entries[0], false, "no body values");

  assert.equal(access.query({ n: "1" }).length, 1);
  assert.equal(access.query({ n: "0" }).length, 1, "n is clamped to at least 1");
  assert.equal(access.query({ n: "9999" }).length, 1);
  assert.equal(access.query({ grep: "EXAMPLE" }).length, 1);
  assert.equal(access.query({ grep: "nothing" }).length, 0);

  for (let index = 0; index < MAX_REQLOG_ENTRIES + 5; index += 1) {
    emit(info(`https://www.example.com/api/${index}`));
  }
  assert.equal(access.size, MAX_REQLOG_ENTRIES);
  const all = access.query({ n: "300" });
  assert.equal(all.length, MAX_REQLOG_ENTRIES);
  assert.equal(all[0].url, "https://www.example.com/api/5");
});

test("recording is additionally gated on the agent being open (nothing before Done)", () => {
  let open = false;
  const gated = scope({ shouldRecord: () => open });
  gated.emit(info("https://www.example.com/login"));
  assert.equal(gated.access.size, 0);
  open = true;
  gated.emit(info("https://www.example.com/api"));
  assert.equal(gated.access.size, 1);
});

test("disabled access never subscribes and clear unsubscribes and empties", () => {
  const off = scope({ enabled: false });
  off.emit(info("https://www.example.com/api"));
  assert.equal(off.access.size, 0);
  assert.equal(off.access.enabled, false);

  const on = scope();
  on.emit(info("https://www.example.com/api"));
  assert.equal(on.access.size, 1);
  on.access.clear();
  assert.equal(on.access.size, 0);
  assert.equal(on.unsubscribed(), true);
});

/** @param {Record<string, unknown>} page */
function sessionWith(page) {
  return /** @type {import("../../src/gate/engine/types.mjs").Session} */ (
    /** @type {unknown} */ ({ engine: "fake", page })
  );
}

test("page helpers: title, tap, probe, storage", async () => {
  const scripted = createScriptedPage({ title: "A title", local: { theme: "dark" } });
  const page = /** @type {Record<string, unknown>} */ (scripted.page);
  const session = sessionWith(page);
  assert.equal(await pageTitle(session), "A title");
  await tapAt(session, 12, 34);
  assert.deepEqual(/** @type {{ clicks: number[][] }} */ (scripted.state).clicks, [[12, 34]]);
  const probe = await probeInPage(session);
  assert.deepEqual(probe.active, {
    tag: "INPUT",
    type: "text",
    ph: "Email",
    filled: true,
  });
  assert.equal(/** @type {unknown[]} */ (probe.inputs).length, 1);
  const storage = await storageInPage(session);
  assert.deepEqual(storage, {
    origin: "https://www.example.com",
    local: { theme: "dark" },
    session: { step: "1" },
  });
});

test("page helpers fail closed when the engine has no page handle", async () => {
  const bare = /** @type {import("../../src/gate/engine/types.mjs").Session} */ ({
    engine: "fake",
  });
  assert.throws(() => pageHandle(bare), /page handle/);
  await assert.rejects(tapAt(bare, 1, 2), /page handle/);
  await assert.rejects(probeInPage(bare), /page handle/);
  await assert.rejects(storageInPage(bare), /page handle/);
  await assert.rejects(
    replayInPage(bare, { url: "https://x.test", method: "GET", headers: {}, body: undefined }),
    /page handle/,
  );
  assert.equal(await pageTitle(bare), "");
});

test("replayInPage uses the page's credentials and caps the body at 20 KB", async () => {
  const long = "x".repeat(25_000);
  const scripted = createScriptedPage({
    response: { status: 201, headers: { "x-test": "1" }, body: long },
  });
  const session = sessionWith(scripted.page);
  const result = await replayInPage(session, {
    url: "https://www.example.com/api",
    method: "POST",
    headers: { accept: "application/json" },
    body: '{"a":1}',
  });
  assert.equal(result.status, 201);
  assert.deepEqual(result.headers, { "x-test": "1" });
  assert.equal(String(result.body).length, 20_000);
  const state = /** @type {{ fetches: Array<{ url: string, init: Record<string, unknown> }> }} */ (
    scripted.state
  );
  assert.equal(state.fetches.length, 1);
  assert.equal(state.fetches[0].url, "https://www.example.com/api");
  assert.equal(state.fetches[0].init.credentials, "include");
  assert.equal(state.fetches[0].init.method, "POST");
});

test("replayInPage turns an in-page network error into {error}", async () => {
  const scripted = createScriptedPage({ fetchError: true });
  const session = sessionWith(scripted.page);
  const result = await replayInPage(session, {
    url: "https://www.example.com/api",
    method: "GET",
    headers: {},
    body: undefined,
  });
  assert.match(String(result.error), /network down/);
});
