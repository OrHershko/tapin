import assert from "node:assert/strict";
import test from "node:test";

import { PAIR_KEY, PASSPHRASE, get, pair, post, request, startTestUi } from "./helpers.mjs";

/**
 * Hard-coded copy of the requirement (PLAN §4/I1 + the page contract). Kept literal on purpose:
 * removing a header from `security-headers.mjs` must fail this test.
 */
const EXPECTED = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; " +
    "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

/**
 * @param {import("./helpers.mjs").ClientResponse} response
 * @param {string} label
 */
function assertSecurityHeaders(response, label) {
  for (const [name, value] of Object.entries(EXPECTED)) {
    assert.equal(response.headers[name], value, `${label}: ${name}`);
  }
}

test("security headers: the module exports exactly the required set", async () => {
  const module = await import("../../src/ui/security-headers.mjs");
  assert.deepEqual(module.SECURITY_HEADERS, EXPECTED);
});

test("security headers: present on pairing, page, open and denial responses", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const wrongHost = await request(fx.port, "/", { host: `evil.example:${fx.port}` });
  assert.equal(wrongHost.status, 421);
  assertSecurityHeaders(wrongHost, "421 host");

  const noSession = await get(fx.port, "", "status");
  assert.equal(noSession.status, 403);
  assertSecurityHeaders(noSession, "403 session");

  const pairing = await request(fx.port, `/?k=${PAIR_KEY}`, {
    host: `127.0.0.1:${fx.port}`,
  });
  assert.equal(pairing.status, 302);
  assertSecurityHeaders(pairing, "302 pairing");
  const cookie = /** @type {string} */ (pairing.headers["set-cookie"]);
  const session = String(Array.isArray(cookie) ? cookie[0] : cookie).split(";")[0];

  const page = await get(fx.port, session, "");
  assert.equal(page.status, 200);
  assertSecurityHeaders(page, "200 page");

  const open = await request(fx.port, "/open");
  assert.equal(open.status, 200);
  assertSecurityHeaders(open, "200 open");

  const wrongMethod = await post(fx.port, session, "frame", {});
  assert.equal(wrongMethod.status, 405);
  assertSecurityHeaders(wrongMethod, "405 method");

  const unknown = await get(fx.port, session, "nope");
  assert.equal(unknown.status, 404);
  assertSecurityHeaders(unknown, "404 unknown");
});

test("security headers: present on POST validation and body-limit errors", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  const host = `127.0.0.1:${fx.port}`;
  const noOrigin = await request(fx.port, "/tap", {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(noOrigin.status, 403);
  assertSecurityHeaders(noOrigin, "403 origin");

  const badType = await post(fx.port, cookie, "tap", {}, { contentType: "text/plain" });
  assert.equal(badType.status, 415);
  assertSecurityHeaders(badType, "415 type");

  const large = await request(fx.port, "/tap", {
    method: "POST",
    headers: { cookie, origin: `http://${host}`, "content-type": "application/json" },
    body: "x".repeat(5000),
  });
  assert.equal(large.status, 413);
  assertSecurityHeaders(large, "413 body");

  const failedUnlock = await post(fx.port, cookie, "unlock", {
    code: "123456",
    passphrase: PASSPHRASE,
    sites: ["alpha"],
  });
  assert.equal(failedUnlock.status, 403);
  assertSecurityHeaders(failedUnlock, "403 unlock");
});

test("security headers: present on local routes, assets and finish", async (t) => {
  const fx = await startTestUi({ config: { doneRedirect: "https://example.com/done" } });
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  const status = await get(fx.port, cookie, "status");
  assert.equal(status.status, 200);
  assertSecurityHeaders(status, "200 status");

  const frame = await get(fx.port, cookie, "frame");
  assert.equal(frame.status, 200);
  assertSecurityHeaders(frame, "200 frame");

  const mode = await get(fx.port, cookie, "mode");
  assert.equal(mode.status, 200);
  assertSecurityHeaders(mode, "200 mode");

  const enroll = await get(fx.port, cookie, "enroll");
  assert.equal(enroll.status, 200);
  assertSecurityHeaders(enroll, "200 enroll");

  const asset = await request(fx.port, "/assets/page.js", { headers: { cookie } });
  assert.equal(asset.status, 200);
  assertSecurityHeaders(asset, "200 asset");

  const noAsset = await request(fx.port, "/assets/page.js");
  assert.equal(noAsset.status, 403);
  assertSecurityHeaders(noAsset, "403 asset");

  const finish = await get(fx.port, cookie, "finish");
  assert.equal(finish.status, 302);
  assertSecurityHeaders(finish, "302 finish");

  const neutral = await startTestUi();
  t.after(() => neutral.close());
  const neutralCookie = await pair(neutral.port);
  const finishPage = await get(neutral.port, neutralCookie, "finish");
  assert.equal(finishPage.status, 200);
  assertSecurityHeaders(finishPage, "200 finish page");
});

test("security headers: present on upstream and page failures", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  await fx.gate.close();
  const frame = await get(fx.port, cookie, "frame");
  assert.equal(frame.status, 502);
  assertSecurityHeaders(frame, "502 frame");

  const failingPage = {
    renderPage() {
      throw new Error("boom");
    },
    assets: new Map(),
  };
  const broken = await startTestUi({ page: failingPage });
  t.after(() => broken.close());
  const brokenCookie = await pair(broken.port);
  const page = await get(broken.port, brokenCookie, "");
  assert.equal(page.status, 500);
  assertSecurityHeaders(page, "500 page");

  const missing = await startTestUi({
    page: { renderPage: () => "", assets: new Map() },
  });
  t.after(() => missing.close());
  const missingCookie = await pair(missing.port);
  const empty = await get(missing.port, missingCookie, "");
  assert.equal(empty.status, 500);
  assertSecurityHeaders(empty, "500 empty page");
});
