import assert from "node:assert/strict";
import test from "node:test";

import { createLogger } from "../../src/logger.mjs";
import { startUi } from "../../src/ui/index.mjs";
import { get, pair, post, request, startTestUi, startStubGate, tempVaultDir } from "./helpers.mjs";
import fs from "node:fs";

/** Routes the legacy UI proxied or handled that must NOT exist on the UI server. */
const REMOVED_ROUTES = [
  "snap",
  "text",
  "probe",
  "auth",
  "headers",
  "reqkeys",
  "captures",
  "cookies",
  "storage",
  "reqlog",
  "fetch",
  "nav",
  "apiget",
  "close",
  "pair",
  "unlock-vaultkey",
  "click",
  "insert",
];

const GET_PROXY_ROUTES = ["frame", "status"];
const POST_PROXY_ROUTES = ["tap", "type", "key", "scroll", "goto", "back", "done", "login", "lock"];

/**
 * @param {number} port
 * @param {string} cookie
 * @param {string} route
 * @param {{ headers?: Record<string, string> }} [options]
 * @returns {Promise<import("./helpers.mjs").ClientResponse>}
 */
function postRoute(port, cookie, route, options = {}) {
  const host = `127.0.0.1:${port}`;
  return request(port, `/${route}`, {
    method: "POST",
    headers: {
      cookie,
      origin: `http://${host}`,
      "content-type": "application/json",
      ...(options.headers ?? {}),
    },
    body: "{}",
  });
}

test("allow-list: every phone GET route is proxied with the phone token", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  fx.gate.reset();
  for (const route of GET_PROXY_ROUTES) {
    const response = await get(fx.port, cookie, route);
    assert.equal(response.status, 200, route);
    const seen = fx.gate.last(route);
    assert.ok(seen, route);
    assert.equal(seen.token, "0123456789abcdef0123456789abcdef");
    assert.equal(seen.method, "GET");
  }
  assert.equal(fx.gate.requests.filter((r) => r.route === "frame").length, 1);
});

test("allow-list: every phone POST route is proxied with the phone token", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  fx.gate.reset();
  for (const route of POST_PROXY_ROUTES) {
    const response = await postRoute(fx.port, cookie, route);
    assert.equal(response.status, 200, route);
    const seen = fx.gate.last(route);
    assert.ok(seen, route);
    assert.equal(seen.token, "0123456789abcdef0123456789abcdef");
    assert.equal(seen.method, "POST");
    assert.deepEqual(seen.body, {});
  }
  assert.equal(fx.ui.getState().pairingClosed, true);
});

test("allow-list: removed and internal routes never reach the gate", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  fx.gate.reset();
  for (const route of REMOVED_ROUTES) {
    const asGet = await get(fx.port, cookie, route);
    const asPost = await postRoute(fx.port, cookie, route);
    assert.equal(asGet.status, 404, `GET ${route}`);
    assert.equal(asPost.status, 404, `POST ${route}`);
  }
  assert.equal(fx.gate.requests.length, 0);
});

test("allow-list: path traversal and encoding tricks answer 404 without a gate call", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  fx.gate.reset();
  const paths = [
    "/frame/../snap",
    "/tap/extra",
    "//tap",
    "/%252e%252e/tap",
    "/tap%2fextra",
    "/tap%2Fextra",
    "/tap%252fextra",
    "/tap%5cextra",
    "/..%2f..%2fetc/passwd",
    "/../../../etc/passwd",
    "/tap%00",
    "/tap\\..\\snap",
  ];
  for (const path of paths) {
    const response = await request(fx.port, path, { headers: { cookie } });
    assert.equal(response.status, 404, path);
  }
  assert.equal(fx.gate.requests.length, 0);
});

test("allow-list: absolute-form request targets are rejected", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const response = await request(fx.port, `http://evil.example/tap`, { method: "GET" });
  assert.equal(response.status, 400);
});

test("methods: known routes reject wrong verbs and ignore method overrides", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  assert.equal((await get(fx.port, cookie, "tap")).status, 405);
  assert.equal((await postRoute(fx.port, cookie, "frame")).status, 405);
  assert.equal((await postRoute(fx.port, cookie, "mode")).status, 405);
  assert.equal((await postRoute(fx.port, cookie, "finish")).status, 405);
  assert.equal((await postRoute(fx.port, cookie, "open")).status, 405);
  const head = await request(fx.port, "/frame", {
    method: "HEAD",
    headers: { cookie },
  });
  assert.equal(head.status, 405);
  const put = await request(fx.port, "/tap", {
    method: "PUT",
    headers: { cookie, origin: `http://127.0.0.1:${fx.port}`, "content-type": "application/json" },
  });
  assert.equal(put.status, 405);
  const override = await request(fx.port, "/tap", {
    method: "GET",
    headers: { cookie, "x-http-method-override": "POST" },
  });
  assert.equal(override.status, 405);
});

test("POSTs: Origin and Content-Type are enforced before the body is read", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  const host = `127.0.0.1:${fx.port}`;
  const missingOrigin = await request(fx.port, "/tap", {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(missingOrigin.status, 403);
  assert.equal(
    (await post(fx.port, cookie, "tap", {}, { origin: "https://evil.example" })).status,
    403,
  );
  assert.equal((await post(fx.port, cookie, "tap", {}, { contentType: "text/plain" })).status, 415);
  const noType = await request(fx.port, "/tap", {
    method: "POST",
    headers: { cookie, origin: `http://${host}`, "content-type": "" },
    body: "{}",
  });
  assert.equal(noType.status, 415);
  assert.equal((await post(fx.port, cookie, "tap", {}, { origin: `https://${host}` })).status, 200);
  assert.equal(
    (await post(fx.port, cookie, "tap", {}, { contentType: "application/json; charset=utf-8" }))
      .status,
    200,
  );
});

test("POSTs: the http Origin hook only exists when remote.mode is none", async (t) => {
  const exposed = await startTestUi({ config: { remote: { mode: "tailscale-serve" } } });
  t.after(() => exposed.close());
  const cookie = await pair(exposed.port);
  const host = `127.0.0.1:${exposed.port}`;
  assert.equal(
    (await post(exposed.port, cookie, "tap", {}, { origin: `http://${host}` })).status,
    403,
  );
  assert.equal(
    (await post(exposed.port, cookie, "tap", {}, { origin: `https://${host}` })).status,
    200,
  );
});

test("POSTs: missing, mismatched and oversized bodies are bounded", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  const host = `127.0.0.1:${fx.port}`;
  const okBody = await request(fx.port, "/tap", {
    method: "POST",
    headers: { cookie, origin: `http://${host}`, "content-type": "application/json" },
    body: `"${"x".repeat(4093)}"`,
  });
  assert.equal(okBody.status, 200);
  const large = await request(fx.port, "/tap", {
    method: "POST",
    headers: { cookie, origin: `http://${host}`, "content-type": "application/json" },
    body: "x".repeat(4097),
  });
  assert.equal(large.status, 413);
  const chunked = await request(fx.port, "/tap", {
    method: "POST",
    headers: { cookie, origin: `http://${host}`, "content-type": "application/json" },
    body: "x".repeat(5000),
    chunked: true,
  });
  assert.equal(chunked.status, 413);
});

test("sessions: every authenticated GET route refuses an absent cookie", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  for (const route of ["frame", "status", "mode", "enroll", "finish"]) {
    const response = await get(fx.port, "", route);
    assert.equal(response.status, 403, route);
  }
  for (const path of ["/assets/page.js", "/assets/page.css"]) {
    const response = await request(fx.port, path);
    assert.equal(response.status, 403, path);
  }
});

test("page: assets are served only from the page map, with a session", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  const js = await request(fx.port, "/assets/page.js", { headers: { cookie } });
  assert.equal(js.status, 200);
  assert.match(String(js.headers["content-type"]), /javascript/);
  assert.equal(js.body, "console.log(1);");
  const css = await request(fx.port, "/assets/page.css", { headers: { cookie } });
  assert.equal(css.status, 200);
  assert.match(String(css.headers["content-type"]), /css/);
  assert.equal((await request(fx.port, "/assets/nope.js", { headers: { cookie } })).status, 404);
  assert.equal((await request(fx.port, "/assets", { headers: { cookie } })).status, 404);
  assert.equal(
    (await request(fx.port, "/assets/page.js", { method: "POST", headers: { cookie } })).status,
    405,
  );
});

test("page: render failures answer 500 with security headers", async (t) => {
  const failingPage = {
    renderPage() {
      throw new Error("boom");
    },
    assets: new Map(),
  };
  const fx = await startTestUi({ page: failingPage });
  t.after(() => fx.close());
  const cookie = await pair(fx.port);
  const response = await get(fx.port, cookie, "");
  assert.equal(response.status, 500);
  assert.equal(response.headers["x-content-type-options"], "nosniff");
});

test("URLs: overlong request targets answer 414", async (t) => {
  const fx = await startTestUi();
  t.after(() => fx.close());
  const response = await request(fx.port, `/${"a".repeat(3000)}`);
  assert.equal(response.status, 414);
});

test("page: a missing default page module answers 500 instead of stopping the server", async (t) => {
  const gate = await startStubGate();
  const dir = tempVaultDir();
  const ui = await startUi(
    {
      role: "ui",
      config: {
        home: dir,
        engine: "camoufox",
        locale: "en",
        sitesDir: dir,
        doneRedirect: null,
        ui: { port: 0, hosts: [], pairWindowMin: 15, maxPairings: 1 },
        gate: { port: gate.port },
        remote: { mode: "none", servePort: 8445 },
        unlockMin: 30,
        idleMin: 15,
        ttlMin: 30,
        agent: { input: true, unsafeCredentialAccess: false },
      },
      secrets: {
        phoneToken: "0123456789abcdef0123456789abcdef",
        pairKey: "fedcba9876543210fedcba9876543210",
      },
      gatePort: gate.port,
      vaultDir: dir,
      uiHosts: ["127.0.0.1"],
      siteLabels: { alpha: "Alpha" },
    },
    {
      logger: createLogger({ sink: () => {} }),
      sleep: async () => {},
      port: 0,
      // Force the default loader to fail: no injected page, and a module specifier
      // that cannot resolve in this environment.
      pageModuleSpecifier: "./__missing_page_module__.mjs",
    },
  );
  t.after(async () => {
    await ui.close("test");
    await gate.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const cookie = await pair(ui.port);
  const response = await get(ui.port, cookie, "");
  assert.equal(response.status, 500);
  assert.match(response.body, /page unavailable/);
  const asset = await request(ui.port, "/assets/page.js", { headers: { cookie } });
  assert.equal(asset.status, 500);
});
