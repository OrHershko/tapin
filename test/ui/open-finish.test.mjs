import assert from "node:assert/strict";
import test from "node:test";

import * as realPage from "../../src/ui/page/index.mjs";
import { get, json, pair, post, request, startTestUi } from "./helpers.mjs";

test("/open: reports only open/until, without a cookie", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const response = await request(fx.port, "/open");
  assert.equal(response.status, 200);
  assert.deepEqual(json(response), { open: false, until: null });
  const unlocked = await startTestUi();
  t.after(() => unlocked.close());
  unlocked.gate.setResponse("status", {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      state: "unlocked",
      expiresAt: "2030-01-01T00:00:00.000Z",
      host: "secret.example",
      title: "secret title",
      sites: ["alpha"],
      taps: 9,
    }),
  });
  const open = await request(unlocked.port, "/open");
  assert.equal(open.status, 200);
  assert.deepEqual(json(open), { open: true, until: "2030-01-01T00:00:00.000Z" });
  assert.equal(open.body.includes("secret"), false);
  assert.equal(Object.keys(json(open)).length, 2);
});

test("/open: is 200 when the gate is down and 405 on POST", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  await fx.gate.close();
  const response = await request(fx.port, "/open");
  assert.equal(response.status, 200);
  assert.deepEqual(json(response), { open: false, until: null });
  assert.equal((await post(fx.port, cookie, "open", {})).status, 405);
});

test("/open: still enforces the Host allow-list", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const response = await request(fx.port, "/open", { host: `evil.example:${fx.port}` });
  assert.equal(response.status, 421);
});

test("/finish: redirects to the configured doneRedirect", async (t) => {
  const fx = await startTestUi({
    config: { doneRedirect: "https://example.com/done?from=tapin" },
  });
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  const response = await get(fx.port, cookie, "finish");
  assert.equal(response.status, 302);
  assert.equal(response.headers.location, "https://example.com/done?from=tapin");
  assert.match(String(response.headers["content-type"] ?? ""), /text\/plain/);
});

test("/finish: serves a neutral close-the-window page by default", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  const response = await get(fx.port, cookie, "finish");
  assert.equal(response.status, 200);
  assert.match(String(response.headers["content-type"]), /text\/html/);
  assert.match(response.body, /close this window/i);
  // No redirect/hard-coded scheme: no URL separator, no href and no Location header.
  assert.equal(response.headers.location, undefined);
  for (const forbidden of ["://", "javascript:", "href="]) {
    assert.equal(response.body.toLowerCase().includes(forbidden), false, forbidden);
  }
});

test("/finish: a dangerous configured redirect falls back to the neutral page", async (t) => {
  const fx = await startTestUi({ config: { doneRedirect: "javascript:alert(1)" } });
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  const response = await get(fx.port, cookie, "finish");
  assert.equal(response.status, 200);
  assert.match(response.body, /close this window/i);
});

test("/: an unsafe doneRedirect never reaches the served page (defence in depth)", async (t) => {
  // The config object bypasses loadConfig on purpose: the page must not rely on it.
  const fx = await startTestUi({
    config: { doneRedirect: "javascript:alert(1)" },
    page: realPage,
  });
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  const response = await get(fx.port, cookie, "");
  assert.equal(response.status, 200);
  assert.equal(response.body.toLowerCase().includes("javascript:"), false);
  assert.equal(response.body.includes("data-done-redirect"), false);
});

test("/finish: requires a session", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  assert.equal((await get(fx.port, "", "finish")).status, 403);
});
