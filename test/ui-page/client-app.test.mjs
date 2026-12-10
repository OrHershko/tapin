import assert from "node:assert/strict";
import test from "node:test";

import fs from "node:fs";

import { renderPage } from "../../src/ui/page/index.mjs";
import { bootPage, FakeElement } from "./fake-boot.mjs";

/**
 * @param {Partial<Parameters<typeof renderPage>[0]>} [over]
 * @returns {string}
 */
const he = JSON.parse(
  fs.readFileSync(new URL("../../src/ui/page/locales/he.json", import.meta.url), "utf8"),
);

function html(over = {}) {
  return renderPage({
    locale: "en",
    siteLabels: { github: "GitHub", example: "Example" },
    doneRedirect: null,
    nonce: "ab12cd34",
    ...over,
  });
}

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

/** @param {import("./fake-dom.mjs").FakeElement} root @returns {string[]} */
function innerHTMLWrites(root) {
  /** @type {string[]} */
  const out = [...root.innerHTMLWrites];
  for (const c of root.children) {
    if (c instanceof FakeElement) out.push(...innerHTMLWrites(c));
  }
  return out;
}

test("unlocked view: site buttons, goto, tap, type", async () => {
  const b = await bootPage({
    html: html({ doneRedirect: "myapp://done" }),
    routes: {
      mode: { enrolled: true, passkey: null },
      status: {
        state: "unlocked",
        sites: ["github"],
        host: "github.com",
        title: "GitHub",
        loggedIn: true,
        taps: 3,
        agent: "open",
        expiresAt: null,
      },
      frame: { body: "jpeg" },
      tap: { ok: 1 },
      type: { ok: 1 },
      goto: { ok: 1 },
      scroll: { ok: 1 },
      key: { ok: 1 },
      back: { ok: 1 },
      done: { ok: 1 },
      lock: { ok: 1 },
      login: { ok: 1 },
    },
  });
  assert.equal(b.el("app").hidden, false);
  assert.equal(b.el("gate").hidden, true);
  const siteBtn = b.el("sb").children.find((/** @type {unknown} */ c) => c instanceof FakeElement);
  assert.ok(siteBtn && siteBtn.textContent === "GitHub");
  assert.match(b.el("st").textContent, /github\.com · GitHub · signed in · taps 3 · agent open/);

  siteBtn.dispatch("click", { type: "click" });
  await b.settle();
  assert.deepEqual(bodyOf(b, "goto"), { site: "github" });

  b.el("f").dispatch("click", { type: "click", clientX: 100, clientY: 200 });
  await b.settle();
  assert.deepEqual(bodyOf(b, "tap"), { x: 100, y: 200 });
  assert.equal(b.el("st").textContent, "Tap sent: 100, 200");

  b.el("t").value = "hello";
  b.document.querySelectorAll('[data-act="send"]')[0].dispatch("click", { type: "click" });
  await b.settle();
  assert.deepEqual(bodyOf(b, "type"), { text: "hello", enter: false });
  assert.equal(b.el("t").value, "");
  assert.equal(b.el("st").textContent, "Sent");
});

test("controls: scroll, key, back, lock, manual, done + doneRedirect", async () => {
  const b = await bootPage({
    html: html({ doneRedirect: "myapp://done" }),
    routes: {
      mode: { enrolled: true, passkey: null },
      status: {
        state: "unlocked",
        sites: [],
        host: "h",
        title: "t",
        taps: 0,
        agent: "locked",
        expiresAt: null,
      },
      frame: { body: "jpeg" },
      scroll: { ok: 1 },
      key: { ok: 1 },
      back: { ok: 1 },
      lock: { ok: 1 },
      login: { ok: 1 },
      done: { ok: 1 },
    },
  });
  /**
   * @param {string} name
   */
  const act = (name) =>
    b.document.querySelectorAll(`[data-act="${name}"]`)[0].dispatch("click", { type: "click" });
  act("up");
  await b.settle();
  assert.deepEqual(bodyOf(b, "scroll"), { dy: -420 });
  act("back");
  await b.settle();
  assert.deepEqual(bodyOf(b, "back"), {});
  act("tab");
  await b.settle();
  assert.deepEqual(bodyOf(b, "key"), { key: "Tab" });
  act("lock");
  await b.settle();
  assert.deepEqual(bodyOf(b, "lock"), {});
  assert.equal(b.el("st").textContent, "Locking and saving…");
  act("manual");
  await b.settle();
  assert.deepEqual(bodyOf(b, "login"), {});

  act("done");
  await b.settle();
  assert.deepEqual(bodyOf(b, "done"), {});
  assert.equal(b.el("fin").hidden, false);
  assert.equal(b.el("app").hidden, true);
  assert.match(
    b.el("finp").textContent,
    /Session saved\. The agent continues on its own\. You can close this screen\./,
  );
  b.flushTimers();
  assert.equal(b.location.href, "myapp://done");
});

test("keyboard-aware layout: body.kb toggles on focus/blur of the text input", async () => {
  const b = await bootPage({
    html: html(),
    routes: {
      mode: { enrolled: true, passkey: null },
      status: { state: "unlocked", sites: [], host: "h", title: "t", taps: 0, agent: "locked" },
    },
  });
  assert.equal(b.document.body.classList.contains("kb"), false);
  b.el("t").focus();
  assert.equal(b.document.body.classList.contains("kb"), true);
  b.el("t").dispatch("blur", { type: "blur" });
  assert.equal(b.document.body.classList.contains("kb"), false);
});

test("XSS: server data in status/site labels/error text is rendered via textContent only", async () => {
  const labelPayload = "<img src=x onerror=alert(1)>";
  const hostPayload = "<script>alert(2)</script>";
  const b = await bootPage({
    html: html({ siteLabels: { x: labelPayload } }),
    routes: {
      mode: { enrolled: true, passkey: null },
      status: {
        state: "unlocked",
        sites: ["x"],
        host: hostPayload,
        title: "<b>evil</b>",
        loggedIn: false,
        taps: 0,
        agent: "open",
        expiresAt: null,
      },
      unlock: { status: 403, body: { error: "no" } },
    },
  });
  // status line carries the payload as inert text
  assert.ok(b.el("st").textContent.includes(hostPayload));
  assert.equal(
    b.el("st").children.filter((/** @type {unknown} */ c) => c instanceof FakeElement).length,
    0,
  );
  // site button label comes from textContent of the row, payload stays text
  const siteBtn = b.el("sb").children.find((/** @type {unknown} */ c) => c instanceof FakeElement);
  assert.ok(siteBtn);
  assert.equal(siteBtn.textContent, labelPayload);
  assert.equal(
    siteBtn.children.filter((/** @type {unknown} */ c) => c instanceof FakeElement).length,
    0,
  );
  // error message rendering
  b.el("gc").value = "000000";
  b.el("gp").value = "whatever passphrase";
  b.el("gb").dispatch("click", { type: "click" });
  await b.settle();
  assert.equal(b.el("gm").textContent, "Refused");
  assert.equal(
    b.el("gm").children.filter((/** @type {unknown} */ c) => c instanceof FakeElement).length,
    0,
  );
  // nothing anywhere used innerHTML
  assert.deepEqual(innerHTMLWrites(b.document.root), []);
});

test("passkey failure path renders the error name as text (payload-safe)", async () => {
  const b = await bootPage({
    html: html(),
    credentials: true,
    routes: {
      mode: { enrolled: true, passkey: PASSKEY },
      status: { state: "locked", sites: [] },
    },
  });
  // fake credentials.get rejects with a payload message
  const nav = /** @type {{ credentials: { get: () => Promise<unknown> } }} */ (b.window.navigator);
  nav.credentials.get = () =>
    Promise.reject(
      Object.assign(new Error("<img src=x onerror=alert(9)>"), { name: "SecurityError" }),
    );
  b.el("pk").dispatch("click", { type: "click" });
  await b.settle();
  assert.ok(b.el("gm").textContent.includes("SecurityError"));
  assert.ok(b.el("gm").textContent.includes("<img src=x onerror=alert(9)>"));
  assert.equal(
    b.el("gm").children.filter((/** @type {unknown} */ c) => c instanceof FakeElement).length,
    0,
  );
  assert.deepEqual(innerHTMLWrites(b.document.root), []);
});

test("enroll secret copy button reports via the status region", async () => {
  const b = await bootPage({
    html: html(),
    routes: {
      mode: { enrolled: false, passkey: null },
      enroll: { secret: "JBSWY3DPEHPK3PXP", uri: "otpauth://totp/tapin?secret=JBSWY3DPEHPK3PXP" },
      status: { state: "locked", sites: [] },
    },
  });
  b.el("cp").dispatch("click", { type: "click" });
  await b.settle();
  assert.equal(b.el("gm").textContent, "Copied");
});

test("hebrew page boots and renders rtl strings through the same script", async () => {
  const b = await bootPage({
    html: html({ locale: "he" }),
    routes: { mode: { enrolled: true, passkey: null }, status: { state: "locked", sites: [] } },
  });
  assert.equal(b.el("gh").textContent, he["gate.titleUnlock"]);
  assert.equal(b.el("gb").textContent, he["gate.titleUnlock"]);
  assert.equal(b.document.documentElement.getAttribute("dir"), "rtl");
});
