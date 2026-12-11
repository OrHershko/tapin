/**
 * Documentation tests for docs/api.md (task W4a): the doc's `### METHOD /route`
 * headings must equal the gate `ROUTE_SPECS`, its `### UI: METHOD /route` headings
 * the `src/ui/router.mjs` exports (plus /, open, finish, assets), and the documented
 * response SHAPES of the agent routes are asserted against a real gate started with
 * the in-repo FakeEngine in every state (locked; unlocked+agent-locked after `login`;
 * unlocked+agent-open after `done`).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createFakeEngine } from "../../src/gate/engine/index.mjs";
import { startGate } from "../../src/gate/index.mjs";
import { ROUTE_SPECS } from "../../src/gate/routes.mjs";
import { createLogger } from "../../src/logger.mjs";
import {
  LOCAL_GET_ROUTES,
  LOCAL_POST_ROUTES,
  PROXY_GET_ROUTES,
  PROXY_POST_ROUTES,
} from "../../src/ui/router.mjs";
import {
  PROFILE_FILE,
  PROFILE_SITE_TAG,
  encryptVault,
  writeVaultFile,
} from "../../src/vault/index.mjs";
import {
  FakeScheduler,
  TOKENS,
  call,
  createScriptedPage,
  makeConfig,
  request,
} from "../gate/support.mjs";
import { PASSPHRASE } from "../ui/helpers.mjs";

const DOC = new URL("../../docs/api.md", import.meta.url);
const AGENT = TOKENS.agentToken;
const PHONE = TOKENS.phoneToken;
const LANDING = "https://alpha.example.com/login";
const STATUS_KEYS =
  "agent captured doneAt doneCount expiresAt fp host loggedIn sites state taps title vault".split(
    " ",
  );
const COOKIE = /** @type {import("../../src/gate/engine/types.mjs").Cookie} */ (
  JSON.parse(
    '{"name":"sid","value":"fixture-value","domain":".example.com","path":"/","expires":4102444800,"httpOnly":true,"secure":true,"sameSite":"Lax"}',
  )
);
const PAGE_REQUEST = /** @type {import("../../src/gate/engine/types.mjs").RequestInfo} */ (
  JSON.parse(
    '{"url":"https://alpha.example.com/api/session?next=%2Fhome","queryKeys":["next"],"method":"GET","resourceType":"xhr","headerNames":["accept","cookie"],"bodyKeys":null}',
  )
);

/** @type {Record<string, Record<string, unknown>>} One valid request body per POST route. */
const BODIES = {
  nav: { url: LANDING },
  click: { text: "Sign in" },
  insert: { text: "agent-typed text" },
  fetch: { url: "https://alpha.example.com/api/session?next=%2Fhome", method: "GET" },
  tap: { x: 10, y: 20 },
  type: { text: "typed" },
  key: { key: "Enter" },
  scroll: { dy: 120 },
  goto: { site: "alpha" },
  unlock: { passphrase: PASSPHRASE, sites: ["alpha", "beta"] },
  "unlock-vaultkey": { vaultKey: `${"A".repeat(43)}=`, sites: ["alpha", "beta"] },
};

/** @param {{ text: string }} res @returns {any} */
function jbody(res) {
  return JSON.parse(res.text);
}

/** @returns {{ gate: Map<string, string>, ui: Map<string, string> }} documented route headings */
function docRoutes() {
  const text = fs.readFileSync(fileURLToPath(DOC), "utf8");
  /** @type {Map<string, string>} */
  const gate = new Map();
  /** @type {Map<string, string>} */
  const ui = new Map();
  for (const m of text.matchAll(/^### (GET|POST) \/([a-z0-9-]+)$/gm)) gate.set(m[2], m[1]);
  for (const m of text.matchAll(/^### UI: (GET|POST) \/([a-z0-9/-]*)$/gm))
    ui.set(m[2] === "" ? "/" : m[2], m[1]);
  return { gate, ui };
}

/** @returns {Map<string, string>} the UI route table as implemented in src/ui/router.mjs */
function uiRouteTable() {
  /** @type {Map<string, string>} */
  const out = new Map([
    ["/", "GET"],
    ["open", "GET"],
    ["finish", "GET"],
    ["assets", "GET"],
  ]);
  for (const name of PROXY_GET_ROUTES) out.set(name, "GET");
  for (const name of PROXY_POST_ROUTES) out.set(name, "POST");
  for (const name of LOCAL_GET_ROUTES) out.set(name, "GET");
  for (const name of LOCAL_POST_ROUTES) out.set(name, "POST");
  return out;
}

/**
 * @param {Map<string, string>} doc
 * @param {Map<string, string>} table
 * @returns {{ missing: string[], extra: string[], wrongMethod: string[] }}
 */
function routeDiff(doc, table) {
  const missing = [...table.keys()].filter((name) => !doc.has(name));
  const extra = [...doc.keys()].filter((name) => !table.has(name));
  const wrongMethod = [...table.entries()]
    .filter(([name, method]) => doc.get(name) !== undefined && doc.get(name) !== method)
    .map(([name, method]) => `${name}: doc=${String(doc.get(name))} table=${method}`);
  return { missing, extra, wrongMethod };
}

/**
 * @param {number} port
 * @param {string} token
 * @param {string} name
 * @param {Record<string, unknown>} [body]
 * @returns {Promise<import("../gate/support.mjs").HttpResult>}
 */
async function routeCall(port, token, name, body) {
  const spec = ROUTE_SPECS.find((entry) => entry.name === name);
  assert.ok(spec, `route ${name} must be in ROUTE_SPECS`);
  if (spec.method === "POST") return call(port, token, name, { body: body ?? {} });
  return call(port, token, name);
}

/**
 * @param {number} port
 * @param {string} token
 * @returns {(name: string, body?: Record<string, unknown>) => Promise<import("../gate/support.mjs").HttpResult>}
 */
function makeGet(port, token) {
  return (name, body) => routeCall(port, token, name, body);
}

/** @param {Record<string, unknown>} body A `status` payload. @returns {void} */
function assertStatusShape(body) {
  assert.deepEqual(Object.keys(body).sort(), STATUS_KEYS);
  for (const key of ["host", "title"]) assert.equal(typeof body[key], "string", key);
  for (const key of ["loggedIn", "vault"]) assert.equal(typeof body[key], "boolean", key);
  for (const key of ["captured", "taps", "doneCount"])
    assert.equal(typeof body[key], "number", key);
  for (const key of ["fp", "doneAt", "expiresAt"])
    assert.ok(body[key] === null || typeof body[key] === "string", key);
  assert.ok(["locked", "unlocked"].includes(/** @type {string} */ (body.state)));
  assert.ok(["open", "locked"].includes(/** @type {string} */ (body.agent)));
  assert.ok(Array.isArray(body.sites));
}

/** @typedef {object} GateFx @property {import("../../src/gate/index.mjs").GateHandle} gate */

/**
 * Start a real gate (HTTP, ephemeral port) with FakeEngine, a scripted page and a
 * one-cookie vault written with the UI test passphrase.
 * @param {import("node:test").TestContext} t
 * @param {{ unsafe?: boolean }} [options]
 * @returns {Promise<GateFx>}
 */
async function bootGate(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapin-apidoc-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const vaultDir = path.join(home, "vault");
  fs.mkdirSync(vaultDir, { recursive: true });
  const blob = encryptVault({ cookies: [COOKIE], origins: [] }, PASSPHRASE, PROFILE_SITE_TAG);
  writeVaultFile(vaultDir, PROFILE_FILE, blob);
  const scheduler = new FakeScheduler();
  const config = makeConfig({
    home,
    agent: { input: true, unsafeCredentialAccess: options.unsafe ?? true },
  });
  const boot = {
    role: "gate",
    config,
    secrets: { agentToken: AGENT, phoneToken: PHONE },
    sites: ["alpha", "beta"],
    startSite: "alpha",
    vaultDir,
    outDir: path.join(home, "out"),
  };
  const scripted = createScriptedPage(
    JSON.parse(
      '{"origin":"https://alpha.example.com","local":{"theme":"dark"},"session":{"step":"1"},"response":{"status":200,"headers":{"content-type":"text/plain"},"body":"ok"}}',
    ),
  );
  const engine = createFakeEngine({
    pages: {
      [LANDING]: { title: "Alpha login", text: "Sign in to Alpha", requests: [PAGE_REQUEST] },
    },
    cookies: [COOKIE],
  });
  const launch = engine.launch.bind(engine);
  engine.launch = async (launchOptions) =>
    Object.assign(await launch(launchOptions), { page: scripted.page });
  const logger = createLogger({ level: "error", sink: () => {} });
  const gate = await startGate(boot, { engine, logger, scheduler, now: () => scheduler.now() });
  t.after(async () => {
    await gate.close("test cleanup").catch(() => {});
  });
  return { gate };
}

/** Assert the documented shapes of the read-only agent routes while the agent is open. @param {number} port @returns {Promise<void>} */
async function assertAgentReadShapes(port) {
  const get = makeGet(port, AGENT);
  const status = /** @type {Record<string, unknown>} */ (jbody(await get("status")));
  assertStatusShape(status);
  assert.equal(status.state, "unlocked");
  assert.equal(status.agent, "open");
  assert.deepEqual(status.sites, ["alpha", "beta"]);
  assert.equal(status.doneCount, 1);
  const snap = await get("snap");
  assert.equal(snap.status, 200);
  assert.equal(snap.headers["content-type"], "image/jpeg");
  assert.ok(snap.body.length > 0);
  assert.deepEqual(jbody(await get("text")), { url: LANDING, text: "Sign in to Alpha" });
  const probe = /** @type {Record<string, unknown>} */ (jbody(await get("probe")));
  assert.deepEqual(Object.keys(probe).sort(), ["active", "inputs"]);
  const active = /** @type {Record<string, unknown>} */ (probe.active);
  assert.deepEqual(Object.keys(active).sort(), ["filled", "ph", "tag", "type"]);
  assert.equal(/** @type {unknown[]} */ (probe.inputs).length, 1);
  assert.deepEqual(jbody(await get("nav", BODIES.nav)), { ok: 1, url: LANDING });
  const navBad = await get("nav", { url: "http://127.0.0.1:9341/" });
  assert.equal(navBad.status, 400);
  assert.deepEqual(jbody(navBad), { error: "host not allowed" });
}

/** Assert the documented shapes of the write/credential agent routes while open. @param {number} port @returns {Promise<void>} */
async function assertAgentCredShapes(port) {
  const get = makeGet(port, AGENT);
  assert.deepEqual(jbody(await get("click", BODIES.click)), { ok: 1, url: LANDING });
  const clickBad = await get("click", {});
  assert.equal(clickBad.status, 400);
  assert.deepEqual(jbody(clickBad), { error: "text or selector" });
  assert.deepEqual(jbody(await get("insert", BODIES.insert)), { ok: 1 });
  const insertBad = await get("insert", { text: "" });
  assert.equal(insertBad.status, 400);
  assert.deepEqual(jbody(insertBad), { error: "text" });
  const cookies = /** @type {Record<string, unknown>[]} */ (jbody(await get("cookies")));
  assert.equal(cookies.length, 1);
  assert.equal(cookies[0].name, "sid");
  assert.equal(cookies[0].domain, ".example.com");
  assert.deepEqual(jbody(await get("storage")), {
    origin: "https://alpha.example.com",
    local: { theme: "dark" },
    session: { step: "1" },
  });
  const reqlog = /** @type {Record<string, unknown>[]} */ (jbody(await get("reqlog")));
  assert.ok(reqlog.length >= 1);
  assert.deepEqual(Object.keys(reqlog[0]).sort(), [
    "at",
    "bodyKeys",
    "headerNames",
    "method",
    "queryKeys",
    "resourceType",
    "url",
  ]);
  assert.deepEqual(reqlog[0].queryKeys, ["next"]);
  assert.deepEqual(jbody(await get("fetch", BODIES.fetch)), {
    status: 200,
    headers: { "content-type": "text/plain" },
    body: "ok",
  });
  const fetchBad = await get("fetch", { url: "https://beta.test/x" });
  assert.equal(fetchBad.status, 400);
  assert.deepEqual(jbody(fetchBad), { error: "host not allowed" });
}

test("docs/api.md headings equal the route tables exactly (gate ROUTE_SPECS, UI router)", () => {
  const { gate, ui } = docRoutes();
  const gateTable = new Map(ROUTE_SPECS.map((entry) => [entry.name, entry.method]));
  assert.deepEqual(
    routeDiff(gate, gateTable),
    { missing: [], extra: [], wrongMethod: [] },
    "gate headings must equal ROUTE_SPECS",
  );
  assert.deepEqual(
    routeDiff(ui, uiRouteTable()),
    { missing: [], extra: [], wrongMethod: [] },
    "UI headings must equal the router exports",
  );
});

test("gate, locked: status shape, other agent routes 403 locked, pair+unlock succeed", async (t) => {
  const fx = await bootGate(t);
  const port = fx.gate.port;
  const pget = makeGet(port, PHONE);
  const get = makeGet(port, AGENT);
  for (const name of ROUTE_SPECS.filter((e) => e.role !== "phone").map((e) => e.name)) {
    if (name === "close") continue; // exercised by its own test below
    const res = await get(name, BODIES[name]);
    if (name === "status") {
      assert.equal(res.status, 200);
      const body = /** @type {Record<string, unknown>} */ (jbody(res));
      assertStatusShape(body);
      assert.equal(body.state, "locked");
      assert.equal(body.agent, "locked");
      assert.equal(body.doneCount, 0);
      assert.deepEqual(body.sites, []);
    } else {
      assert.equal(res.status, 403, name);
      assert.deepEqual(jbody(res), { error: "locked" }, name);
    }
  }
  const phoneLocked = ROUTE_SPECS.filter(
    (e) => e.role === "phone" && !e.states.includes("locked"),
  ).map((e) => e.name);
  for (const name of phoneLocked) {
    const res = await pget(name, BODIES[name]);
    assert.equal(res.status, 403, name);
    assert.deepEqual(jbody(res), { error: "locked" }, name);
  }
  assert.deepEqual(jbody(await pget("pair", {})), { ok: 1 });
  assert.equal((await pget("unlock", BODIES.unlock)).status, 200);
});

test("gate, unlocked: login re-locks agent routes, done opens them with the doc shapes", async (t) => {
  const fx = await bootGate(t);
  const port = fx.gate.port;
  const pget = makeGet(port, PHONE);
  const get = makeGet(port, AGENT);
  await pget("pair", {});
  await pget("unlock", BODIES.unlock);
  assert.deepEqual(jbody(await pget("login", {})), { ok: 1 });
  for (const name of ROUTE_SPECS.filter((e) => e.agentOpen).map((e) => e.name)) {
    const res = await get(name, BODIES[name]);
    assert.equal(res.status, 403, name);
    assert.deepEqual(jbody(res), { error: "locked" }, name);
  }
  assert.deepEqual(jbody(await pget("done", {})), { ok: 1 });
  const status = /** @type {Record<string, unknown>} */ (jbody(await get("status")));
  assert.equal(status.agent, "open");
  assert.equal(status.doneCount, 1);
  await assertAgentReadShapes(port);
  await assertAgentCredShapes(port);
});

test("gate, unlocked: phone routes, method handling, wrong role/token", async (t) => {
  const fx = await bootGate(t);
  const port = fx.gate.port;
  const pget = makeGet(port, PHONE);
  await pget("pair", {});
  await pget("unlock", BODIES.unlock);
  const frame = await pget("frame");
  assert.equal(frame.status, 200);
  assert.equal(frame.headers["content-type"], "image/jpeg");
  assert.equal(frame.headers["x-vw"], "430");
  assert.equal(frame.headers["x-vh"], "860");
  for (const name of ["tap", "type", "key", "scroll", "back"])
    assert.deepEqual(jbody(await pget(name, BODIES[name])), { ok: 1 }, name);
  assert.deepEqual(jbody(await pget("goto", BODIES.goto)), { ok: 1 });
  const gotoBad = await pget("goto", { site: "nope" });
  assert.equal(gotoBad.status, 400);
  assert.deepEqual(jbody(gotoBad), { error: "site" });
  assert.deepEqual(jbody(await pget("done", {})), { ok: 1 });
  const pairAgain = await pget("pair", {});
  assert.equal(pairAgain.status, 403);
  assert.deepEqual(jbody(pairAgain), { error: "pairing closed" });
  assert.deepEqual(jbody(await pget("unlock", BODIES.unlock)), { error: "no" });
  assert.deepEqual(jbody(await pget("unlock-vaultkey", BODIES["unlock-vaultkey"])), {
    error: "no",
  });
  const postOnGet = await call(port, AGENT, "snap", { body: {} });
  assert.equal(postOnGet.status, 404);
  assert.deepEqual(jbody(postOnGet), { error: "route" });
  const putOnPost = await request(port, `/${PHONE}/done`, { method: "PUT", body: "{}" });
  assert.equal(putOnPost.status, 405);
  assert.deepEqual(jbody(putOnPost), { error: "method" });
  assert.deepEqual(
    jbody(await call(port, AGENT, "done", { body: {} })),
    { error: "route" },
    "agent cannot call phone routes",
  );
  const unknownToken = await request(port, `/${"f".repeat(48)}/status`);
  assert.equal(unknownToken.status, 404);
  assert.equal(unknownToken.text, "not found");
});

test("gate: POST close works while locked and shuts the gate down", async (t) => {
  const fx = await bootGate(t);
  const res = await routeCall(fx.gate.port, AGENT, "close", {});
  assert.equal(res.status, 200);
  assert.deepEqual(jbody(res), { ok: 1 });
  await fx.gate.closed;
  await assert.rejects(call(fx.gate.port, AGENT, "status"));
});
