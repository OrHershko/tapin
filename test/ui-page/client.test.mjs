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

test("gate is shown while locked; unlock view painted from mode/status", async () => {
  const b = await bootPage({
    html: html(),
    credentials: true,
    routes: {
      mode: { enrolled: true, passkey: null },
      status: { state: "locked", sites: [] },
    },
  });
  assert.equal(b.el("gate").hidden, false);
  assert.equal(b.el("app").hidden, true);
  assert.equal(b.el("gh").textContent, "Unlock");
  assert.equal(b.el("gb").textContent, "Unlock");
  assert.equal(b.el("gs").hidden, false);
  assert.equal(b.el("gcnt").textContent, "All (2)");
  assert.equal(b.el("gp").autocomplete, "current-password");
  assert.equal(b.el("pk").hidden, true);
  assert.equal(b.el("pka").hidden, false, "enrolled without passkey -> set-up button visible");
  assert.equal(b.el("pkr").hidden, true);
});

test("enroll view shows the secret; submit posts {code, passphrase, passphrase2}", async () => {
  const b = await bootPage({
    html: html(),
    routes: {
      mode: { enrolled: false, passkey: null },
      enroll: { secret: "JBSWY3DPEHPK3PXP", uri: "otpauth://totp/tapin?secret=JBSWY3DPEHPK3PXP" },
      status: { state: "locked", sites: [] },
    },
  });
  assert.equal(b.el("gh").textContent, "Set up");
  assert.equal(b.el("sec").textContent, "JBSWY3DPEHPK3PXP");
  assert.equal(b.el("uri").href, "otpauth://totp/tapin?secret=JBSWY3DPEHPK3PXP");
  assert.equal(b.el("gp2w").hidden, false);
  assert.equal(b.el("gb").textContent, "Save and set up");
  assert.equal(b.el("gp").autocomplete, "new-password");
  b.el("gc").value = "123456";
  b.el("gp").value = "correct horse battery";
  b.el("gp2").value = "correct horse battery";
  b.el("gb").dispatch("click", { type: "click" });
  await b.settle();
  assert.deepEqual(bodyOf(b, "enroll"), {
    code: "123456",
    passphrase: "correct horse battery",
    passphrase2: "correct horse battery",
  });
});

test("unlock posts exactly {code, passphrase, sites} with the selected site ids", async () => {
  const b = await bootPage({
    html: html(),
    routes: {
      mode: { enrolled: true, passkey: null },
      status: { state: "locked", sites: [] },
      unlock: { status: 403, body: { error: "no" } },
    },
  });
  const boxes = b.el("gs").querySelectorAll("input[type=checkbox]");
  const ex = boxes.find(
    (/** @type {import("./fake-dom.mjs").FakeElement} */ x) => x.value === "example",
  );
  assert.ok(ex);
  ex.checked = false;
  ex.dispatch("change", { type: "change" });
  assert.equal(b.el("gcnt").textContent, "1 of 2");
  b.el("gc").value = "654321";
  b.el("gp").value = "correct horse battery";
  b.el("gb").dispatch("click", { type: "click" });
  await b.settle();
  assert.deepEqual(bodyOf(b, "unlock"), {
    code: "654321",
    passphrase: "correct horse battery",
    sites: ["github"],
  });
  // refusal renders a fixed message, never server text
  assert.equal(b.el("gm").textContent, "Refused");
});

test("passkey unlock button exists only when navigator.credentials exists", async () => {
  const without = await bootPage({
    html: html(),
    credentials: false,
    routes: { mode: { enrolled: true, passkey: PASSKEY }, status: { state: "locked", sites: [] } },
  });
  assert.equal(without.el("pk").hidden, true, "no WebAuthn -> no passkey button");
  const withCred = await bootPage({
    html: html(),
    credentials: true,
    routes: { mode: { enrolled: true, passkey: PASSKEY }, status: { state: "locked", sites: [] } },
  });
  assert.equal(withCred.el("pk").hidden, false);
  assert.equal(withCred.el("pkr").hidden, false);
  assert.equal(withCred.el("fb").className, "");
});

test("passkey unlock posts {prfOutput, sites, counter} with a 32-byte PRF", async () => {
  const b = await bootPage({
    html: html(),
    credentials: true,
    prfBase64: PRF,
    routes: {
      mode: { enrolled: true, passkey: PASSKEY },
      status: { state: "locked", sites: [] },
      "passkey-unlock": { ok: 1 },
    },
  });
  b.el("pk").dispatch("click", { type: "click" });
  await b.settle();
  const body = bodyOf(b, "passkey-unlock");
  assert.deepEqual(Object.keys(body).sort(), ["counter", "prfOutput", "sites"]);
  assert.equal(Buffer.from(String(body.prfOutput), "base64").length, 32);
  assert.equal(body.counter, 7);
  assert.deepEqual(body.sites, ["github", "example"]);
});
