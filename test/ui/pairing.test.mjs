import assert from "node:assert/strict";
import test from "node:test";

import {
  PAIR_KEY,
  get,
  pair,
  post,
  request,
  sessionCookieOf,
  setCookieHeaderOf,
  startTestUi,
} from "./helpers.mjs";

test("pairing: first use sets the hardened cookie and opens the page", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const response = await request(fx.port, `/?k=${PAIR_KEY}`);
  assert.equal(response.status, 302);
  assert.equal(response.headers.location, "/");
  const setCookie = setCookieHeaderOf(response);
  assert.match(setCookie, /^s=[0-9a-f]{48};/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Path=\//);
  assert.match(setCookie, /Max-Age=14400/);
  const cookie = sessionCookieOf(response);
  const page = await get(fx.port, cookie, "");
  assert.equal(page.status, 200);
  assert.match(page.body, /data-nonce=/);
  assert.match(page.body, /alpha,beta/);
  assert.match(String(page.headers["content-type"]), /text\/html/);
  assert.equal(fx.ui.getState().pairedCount, 1);
  assert.equal(fx.ui.getState().sessionActive, true);
});

test("pairing: a used link answers 403 and the first pairing wins", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  assert.notEqual(await pair(fx.port), "");
  const second = await request(fx.port, `/?k=${PAIR_KEY}`);
  assert.equal(second.status, 403);
  assert.equal(fx.ui.getState().pairedCount, 1);
  assert.equal(fx.gate.requests.filter((r) => r.route === "pair").length, 1);
});

test("pairing: a wrong key never consumes the one use", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const wrong = await request(fx.port, `/?k=${"0".repeat(32)}`);
  assert.equal(wrong.status, 403);
  assert.equal(fx.ui.getState().pairedCount, 0);
  assert.equal(fx.gate.requests.length, 0);
  assert.notEqual(await pair(fx.port), "");
});

test("pairing: reloading with the key while paired redirects without a new pairing", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  const again = await request(fx.port, `/?k=${PAIR_KEY}`, { headers: { cookie } });
  assert.equal(again.status, 302);
  assert.equal(again.headers.location, "/");
  assert.equal(again.headers["set-cookie"], undefined);
  assert.equal(fx.ui.getState().pairedCount, 1);
});

test("pairing: the window expires from process start and is not extended", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const state = fx.ui.getState();
  assert.equal(state.windowExpiresAt, fx.clock.now() + 15 * 60 * 1000);
  fx.clock.advance(15 * 60 * 1000);
  const expired = await request(fx.port, `/?k=${PAIR_KEY}`);
  assert.equal(expired.status, 403);
  assert.equal(fx.ui.getState().pairedCount, 0);
  fx.clock.advance(60 * 1000);
  const late = await request(fx.port, `/?k=${PAIR_KEY}`);
  assert.equal(late.status, 403);
  assert.equal(fx.ui.getState().windowExpiresAt, state.windowExpiresAt);
});

test("pairing: maxPairings replaces the previous session", async (t) => {
  const fx = await startTestUi({ config: { ui: { maxPairings: 2 } } });
  t.after(() => fx.close());
  const first = await pair(fx.port);
  const secondResponse = await request(fx.port, `/?k=${PAIR_KEY}`);
  const second = sessionCookieOf(secondResponse);
  assert.equal(secondResponse.status, 302);
  assert.notEqual(first, second);
  assert.equal((await get(fx.port, first, "mode")).status, 403);
  assert.equal((await get(fx.port, second, "mode")).status, 200);
  assert.equal(fx.gate.requests.filter((r) => r.route === "pair").length, 2);
  assert.equal(fx.ui.getState().pairedCount, 2);
});

test("pairing: 12 concurrent same-key requests yield exactly one pairing", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  // A delayed gate keeps every request inside the reservation window simultaneously.
  fx.gate.setResponse("pair", { status: 200, body: '{"ok":1}', delayMs: 150 });
  const responses = await Promise.all(
    Array.from({ length: 12 }, () => request(fx.port, `/?k=${PAIR_KEY}`)),
  );
  const won = responses.filter((response) => response.status === 302);
  const refused = responses.filter((response) => response.status === 403);
  assert.equal(won.length, 1, `exactly one winner, got ${won.length}`);
  assert.equal(refused.length, 11);
  assert.equal(
    responses.filter((response) => sessionCookieOf(response) !== "").length,
    1,
    "exactly one session cookie",
  );
  assert.equal(fx.gate.requests.filter((request_) => request_.route === "pair").length, 1);
  assert.equal(fx.ui.getState().pairedCount, 1);
});

test("pairing: onPaired fires once per successful pairing, never for a refused key", async (t) => {
  /** @type {number[]} */
  const counts = [];
  const fx = await startTestUi({
    config: { ui: { maxPairings: 2 } },
    onPaired: (count) => counts.push(count),
  });
  t.after(() => fx.close());
  const wrong = await request(fx.port, `/?k=${"0".repeat(32)}`);
  assert.equal(wrong.status, 403);
  assert.deepEqual(counts, []);
  assert.notEqual(await pair(fx.port), "");
  assert.deepEqual(counts, [1]);
  const second = await request(fx.port, `/?k=${PAIR_KEY}`);
  assert.equal(second.status, 302);
  assert.deepEqual(counts, [1, 2]);
  const exhausted = await request(fx.port, `/?k=${PAIR_KEY}`);
  assert.equal(exhausted.status, 403);
  assert.deepEqual(counts, [1, 2], "a refused pairing must not fire the event");
});

test("pairing: a failed gate pair call rolls the reservation back", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  fx.gate.setResponse("pair", {
    status: 500,
    headers: { "content-type": "application/json" },
    body: '{"error":"x"}',
  });
  const failed = await request(fx.port, `/?k=${PAIR_KEY}`);
  assert.equal(failed.status, 403);
  assert.equal(fx.ui.getState().pairedCount, 0);
  fx.gate.reset();
  const retry = await request(fx.port, `/?k=${PAIR_KEY}`);
  assert.equal(retry.status, 302);
});

test("pairing: an unreachable gate answers 502 and does not consume the link", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  await fx.gate.close();
  const response = await request(fx.port, `/?k=${PAIR_KEY}`);
  assert.equal(response.status, 502);
  assert.equal(fx.ui.getState().pairedCount, 0);
});

test("pairing: a proxied done closes pairing for good", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  const done = await post(fx.port, cookie, "done", {});
  assert.equal(done.status, 200);
  assert.equal(fx.ui.getState().pairingClosed, true);
  assert.equal((await request(fx.port, `/?k=${PAIR_KEY}`)).status, 403);
  assert.equal((await get(fx.port, cookie, "")).status, 200);
});

test("pairing: Host is allow-listed case-insensitively and port-aware before the key", async (t) => {
  const fx = await startTestUi({ uiHosts: ["127.0.0.1", "LOCALHOST"], config: { ui: {} } });
  t.after(() => fx.close());
  const rebinding = await request(fx.port, `/?k=${PAIR_KEY}`, { host: `evil.example:${fx.port}` });
  assert.equal(rebinding.status, 421);
  assert.equal(fx.gate.requests.length, 0);
  const wrongPort = await request(fx.port, `/?k=${PAIR_KEY}`, { host: "127.0.0.1:1" });
  assert.equal(wrongPort.status, 421);
  const upper = await request(fx.port, `/?k=${PAIR_KEY}`, {
    host: `LocalHost:${fx.port}`,
  });
  assert.equal(upper.status, 302);
});

test("pairing: Sec-Fetch-Site other than same-origin/none is refused", async (t) => {
  const cross = await startTestUi();
  t.after(() => cross.close());
  const refused = await request(cross.port, `/?k=${PAIR_KEY}`, {
    headers: { "sec-fetch-site": "cross-site" },
  });
  assert.equal(refused.status, 403);
  assert.equal(cross.gate.requests.length, 0);
  const allowed = await request(cross.port, `/?k=${PAIR_KEY}`, {
    headers: { "sec-fetch-site": "none" },
  });
  assert.equal(allowed.status, 302);

  const same = await startTestUi();
  t.after(() => same.close());
  const sameOrigin = await request(same.port, `/?k=${PAIR_KEY}`, {
    headers: { "sec-fetch-site": "same-origin" },
  });
  assert.equal(sameOrigin.status, 302);
});

test("pairing: root without a session is refused", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const response = await get(fx.port, "", "");
  assert.equal(response.status, 403);
  assert.match(response.body, /pair link required/);
});
