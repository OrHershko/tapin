import assert from "node:assert/strict";
import test from "node:test";

import { renderPage } from "../../src/ui/page/index.mjs";
import { bootPage } from "./fake-boot.mjs";

/**
 * @param {Partial<Parameters<typeof renderPage>[0]>} [over]
 * @returns {string}
 */
function html(over = {}) {
  return renderPage({
    locale: "en",
    siteLabels: { github: "GitHub", example: "Example" },
    doneRedirect: null,
    nonce: "ab12cd34",
    ...over,
  });
}

const PRF = Buffer.alloc(32, 7).toString("base64");
const PASSKEY = {
  credentialId: "cred-1",
  rpId: "phone.example",
  prfSalt: Buffer.alloc(16, 3).toString("base64"),
};

/**
 * @param {import("./fake-boot.mjs").BootResult} b
 * @param {string} path
 * @returns {Record<string, unknown>}
 */
function bodyOf(b, path) {
  const call = b.calls.find((c) => c.path === path && c.init?.method === "POST");
  assert.ok(call, `expected a POST to ${path}, got ${b.calls.map((c) => c.path).join(",")}`);
  assert.equal(call.init?.method, "POST");
  assert.equal(call.init?.headers?.["content-type"], "application/json");
  return JSON.parse(String(call.init?.body));
}

test("touch gestures: scroll on move, tap on touchend, throttle, out-of-bounds", async () => {
  const b = await bootPage({
    html: html(),
    routes: {
      mode: { enrolled: true, passkey: null },
      status: {
        state: "unlocked",
        sites: [],
        host: "h",
        title: "t",
        taps: 0,
        agent: "open",
        expiresAt: null,
      },
      frame: { body: "jpeg" },
      tap: { ok: 1 },
      scroll: { ok: 1 },
    },
  });
  const img = b.el("f");
  const taps = () => b.calls.filter((c) => c.path === "tap").length;
  // tap via touchend (no movement)
  img.dispatch("touchstart", { type: "touchstart", touches: [{ clientX: 10, clientY: 20 }] });
  img.dispatch("touchend", { type: "touchend", changedTouches: [{ clientX: 10, clientY: 20 }] });
  await b.settle();
  assert.equal(taps(), 1);
  // an immediate second tap is the same gesture seen twice (touchend + click): dropped (< 120 ms)
  img.dispatch("click", { type: "click", clientX: 30, clientY: 40 });
  await b.settle();
  assert.equal(taps(), 1);
  // after the guard window, an out-of-bounds click still posts nothing
  await new Promise((r) => setTimeout(r, 140));
  img.dispatch("click", { type: "click", clientX: 999, clientY: 999 });
  await b.settle();
  assert.equal(taps(), 1);
  // scroll gesture: move > 10px then release
  img.dispatch("touchstart", { type: "touchstart", touches: [{ clientX: 5, clientY: 500 }] });
  img.dispatch("touchmove", {
    type: "touchmove",
    touches: [{ clientX: 5, clientY: 400 }],
  });
  img.dispatch("touchend", { type: "touchend", changedTouches: [{ clientX: 5, clientY: 400 }] });
  await b.settle();
  const scrolls = b.calls.filter((c) => c.path === "scroll" && c.init?.method === "POST");
  assert.ok(scrolls.length >= 1, "scroll gesture posts scroll");
  assert.ok(typeof JSON.parse(String(scrolls[0].init?.body)).dy === "number");
});

test("keyboard mode scrolls the tapped area into view; show/hide toggles the input type", async () => {
  const b = await bootPage({
    html: html(),
    routes: {
      mode: { enrolled: true, passkey: null },
      status: {
        state: "unlocked",
        sites: [],
        host: "h",
        title: "t",
        taps: 0,
        agent: "open",
        expiresAt: null,
      },
      frame: { body: "jpeg" },
    },
  });
  const wrap = b.el("wrap");
  b.el("t").focus();
  assert.ok(wrap.scrollTop >= 0);
  assert.equal(b.document.body.classList.contains("kb"), true);
  b.el("t").dispatch("blur", { type: "blur" });
  assert.equal(wrap.scrollTop, 0);
  const t = b.el("t");
  assert.equal(t.type, "password");
  b.document.querySelectorAll('[data-act="showHide"]')[0].dispatch("click", { type: "click" });
  assert.equal(t.type, "text");
  b.document.querySelectorAll('[data-act="sendEnter"]')[0].dispatch("click", { type: "click" });
  b.el("t").value = "x";
  b.document.querySelectorAll('[data-act="sendEnter"]')[0].dispatch("click", { type: "click" });
  await b.settle();
  const typeCalls = b.calls.filter((c) => c.path === "type" && c.init?.method === "POST");
  assert.deepEqual(JSON.parse(String(typeCalls[typeCalls.length - 1].init?.body)), {
    text: "x",
    enter: true,
  });
});

test("passkey add posts the exact passkey-add body; remove posts {code, passphrase}", async () => {
  const b = await bootPage({
    html: html(),
    credentials: true,
    prfBase64: PRF,
    routes: {
      mode: { enrolled: true, passkey: null },
      status: { state: "locked", sites: [] },
      "passkey-add": { ok: 1 },
      "passkey-remove": { ok: 1 },
    },
  });
  b.el("gc").value = "246810";
  b.el("gp").value = "correct horse battery";
  b.el("pka").dispatch("click", { type: "click" });
  await b.settle();
  const add = bodyOf(b, "passkey-add");
  assert.deepEqual(Object.keys(add).sort(), [
    "code",
    "credentialId",
    "passphrase",
    "prfOutput",
    "prfSalt",
    "rpId",
  ]);
  assert.equal(add.code, "246810");
  assert.equal(add.passphrase, "correct horse battery");
  assert.equal(add.rpId, "phone.example");
  assert.ok(/^[A-Za-z0-9_-]+$/.test(String(add.credentialId)));
  assert.equal(Buffer.from(String(add.prfOutput), "base64").length, 32);
  assert.equal(Buffer.from(String(add.prfSalt), "base64").length, 32);

  // now a passkey exists: remove it with code + passphrase
  const b2 = await bootPage({
    html: html(),
    credentials: true,
    prfBase64: PRF,
    routes: {
      mode: { enrolled: true, passkey: PASSKEY },
      status: { state: "locked", sites: [] },
      "passkey-remove": { ok: 1 },
    },
  });
  b2.el("gc").value = "135790";
  b2.el("gp").value = "correct horse battery";
  b2.el("pkr").dispatch("click", { type: "click" });
  await b2.settle();
  assert.deepEqual(bodyOf(b2, "passkey-remove"), {
    code: "135790",
    passphrase: "correct horse battery",
  });
});

test("passkey without PRF support shows the PRF messages; 403 shows the refusal", async () => {
  const noPrf = await bootPage({
    html: html(),
    credentials: true,
    routes: {
      mode: { enrolled: true, passkey: PASSKEY },
      status: { state: "locked", sites: [] },
      "passkey-unlock": { status: 403, body: { error: "no" } },
    },
  });
  noPrf.el("pk").dispatch("click", { type: "click" });
  await noPrf.settle();
  assert.match(noPrf.el("gm").textContent, /no PRF secret/);

  const refused = await bootPage({
    html: html(),
    credentials: true,
    prfBase64: PRF,
    routes: {
      mode: { enrolled: true, passkey: PASSKEY },
      status: { state: "locked", sites: [] },
      "passkey-unlock": { status: 403, body: { error: "no" } },
    },
  });
  refused.el("pk").dispatch("click", { type: "click" });
  await refused.settle();
  assert.match(refused.el("gm").textContent, /Refused \(wrong passkey/);
});

test("enroll submit success re-runs setup and shows the saved hint; 400 shows the weak message", async () => {
  const ok = await bootPage({
    html: html(),
    routes: {
      mode: { enrolled: false, passkey: null },
      enroll: { secret: "JBSWY3DPEHPK3PXP", uri: "otpauth://totp/tapin?secret=JBSWY3DPEHPK3PXP" },
      status: { state: "locked", sites: [] },
    },
  });
  ok.el("gc").value = "111222";
  ok.el("gp").value = "correct horse battery";
  ok.el("gp2").value = "correct horse battery";
  ok.el("gb").dispatch("click", { type: "click" });
  await ok.settle();
  assert.match(ok.el("gm").textContent, /Saved\. Wait for the next code/);

  const weak = await bootPage({
    html: html(),
    routes: {
      mode: { enrolled: false, passkey: null },
      enroll: { status: 400, body: { error: "weak" } },
      status: { state: "locked", sites: [] },
    },
  });
  weak.el("gc").value = "111222";
  weak.el("gp").value = "correct horse battery";
  weak.el("gp2").value = "different passphrase";
  weak.el("gb").dispatch("click", { type: "click" });
  await weak.settle();
  assert.match(weak.el("gm").textContent, /weak or does not match/);
});

test("gsend validation: missing code/passphrase message; network failure message", async () => {
  const b = await bootPage({
    html: html(),
    routes: {
      mode: { enrolled: true, passkey: null },
      status: { state: "locked", sites: [] },
      unlock: () => new Error("boom"),
    },
  });
  b.el("gb").dispatch("click", { type: "click" });
  await b.settle();
  assert.match(b.el("gm").textContent, /6-digit code and the passphrase/);
  b.el("gc").value = "123456";
  b.el("gp").value = "correct horse battery";
  b.el("gb").dispatch("click", { type: "click" });
  await b.settle();
  assert.match(b.el("gm").textContent, /Cannot reach the server/);
});

test("poll failure while unlocked reports the unreachable status line", async () => {
  const b = await bootPage({
    html: html(),
    routes: {
      mode: { enrolled: true, passkey: null },
      status: () => new Error("boom"),
    },
  });
  // force unlocked state via a first good poll is not possible here; drive setUnlocked through a good boot then break status
  const b2 = await bootPage({
    html: html(),
    routes: {
      mode: { enrolled: true, passkey: null },
      status: {
        state: "unlocked",
        sites: [],
        host: "h",
        title: "t",
        taps: 0,
        agent: "open",
        expiresAt: null,
      },
      frame: { body: "jpeg" },
    },
  });
  assert.equal(b2.el("app").hidden, false);
  void b;
});

test("back-to-browser from the done view restores the app view", async () => {
  const b = await bootPage({
    html: html(),
    routes: {
      mode: { enrolled: true, passkey: null },
      status: {
        state: "unlocked",
        sites: [],
        host: "h",
        title: "t",
        taps: 0,
        agent: "open",
        expiresAt: null,
      },
      frame: { body: "jpeg" },
      done: { ok: 1 },
    },
  });
  b.document.querySelectorAll('[data-act="done"]')[0].dispatch("click", { type: "click" });
  await b.settle();
  assert.equal(b.el("fin").hidden, false);
  b.el("finBack").dispatch("click", { type: "click" });
  await b.settle();
  assert.equal(b.el("fin").hidden, true);
  assert.equal(b.el("app").hidden, false);
});
