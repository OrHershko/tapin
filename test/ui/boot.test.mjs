import assert from "node:assert/strict";
import test from "node:test";

import { ConfigError } from "../../src/errors.mjs";
import { hostAllowed, parseHostSpec, validateBoot } from "../../src/ui/boot.mjs";
import { makeBoot, PHONE_TOKEN, PAIR_KEY } from "./helpers.mjs";

const base = () => makeBoot({ gatePort: 9340, vaultDir: "/tmp/tapin-vault" });

/** @param {Record<string, unknown>} patch */
function bootWith(patch) {
  return { ...base(), ...patch };
}

/** @param {unknown} value @param {RegExp} [match] */
function rejects(value, match) {
  assert.throws(
    () => validateBoot(value),
    (err) => err instanceof ConfigError && (!match || match.test(err.message)),
  );
}

test("boot: a valid message is normalized and frozen", () => {
  const boot = validateBoot(bootWith({ uiHosts: ["127.0.0.1", "Example.COM:8445"] }));
  assert.equal(boot.role, "ui");
  assert.deepEqual(boot.uiHosts, ["127.0.0.1", "example.com:8445"]);
  assert.equal(boot.secrets.phoneToken, PHONE_TOKEN);
  assert.equal(boot.secrets.pairKey, PAIR_KEY);
  assert.equal(boot.gatePort, 9340);
  assert.equal(boot.config.ui.pairWindowMin, 15);
  assert.equal(boot.config.ui.maxPairings, 1);
  assert.ok(Object.isFrozen(boot));
});

test("boot: unknown keys, roles and secret names are rejected", () => {
  rejects(bootWith({ extra: true }), /unknown key/);
  rejects(bootWith({ role: "gate" }), /role/);
  rejects(bootWith({ secrets: { phoneToken: PHONE_TOKEN, pairKey: PAIR_KEY, extra: "x" } }));
  rejects(bootWith({ secrets: { phoneToken: PHONE_TOKEN } }));
});

test("boot: tokens must be 24-64 lowercase hex", () => {
  for (const value of ["", "abc", "A".repeat(32), "g".repeat(32), "a".repeat(23), "a".repeat(65)]) {
    rejects(bootWith({ secrets: { phoneToken: value, pairKey: PAIR_KEY } }), /24-64 lowercase hex/);
  }
  validates({ phoneToken: "a".repeat(24), pairKey: "f".repeat(64) });
});

/** @param {{ phoneToken: string, pairKey: string }} secrets */
function validates(secrets) {
  const boot = validateBoot(bootWith({ secrets }));
  assert.equal(boot.secrets.phoneToken, secrets.phoneToken);
}

test("boot: gate port and vault dir are checked", () => {
  for (const port of [0, -1, 65536, 1.5, "9340"]) rejects(bootWith({ gatePort: port }));
  rejects(bootWith({ vaultDir: "relative/path" }), /absolute/);
  rejects(bootWith({ vaultDir: "" }), /absolute/);
  rejects(bootWith({ vaultDir: 42 }), /absolute/);
});

test("boot: uiHosts entries are bare host[:port] specs", () => {
  for (const hosts of [
    [],
    ["https://example.com"],
    ["example.com/path"],
    ["*"],
    ["exa mple.com"],
    ["example.com:0"],
    ["example.com:65536"],
    ["example.com."],
    ["[::1"],
  ]) {
    rejects(bootWith({ uiHosts: hosts }));
  }
  rejects(bootWith({ uiHosts: "example.com" }));
  const boot = validateBoot(bootWith({ uiHosts: ["[::1]:9341", "127.0.0.1"] }));
  assert.deepEqual(boot.uiHosts, ["[::1]:9341", "127.0.0.1"]);
});

/** @returns {Record<string, unknown>} */
const baseConfig = () => /** @type {Record<string, unknown>} */ (base().config);
/** @returns {Record<string, unknown>} */
const baseUi = () => /** @type {Record<string, unknown>} */ (baseConfig().ui);
/** @param {Record<string, unknown>} patch */
const bootConfig = (patch) => bootWith({ config: { ...baseConfig(), ...patch } });
/** @param {Record<string, unknown>} patch */
const bootUi = (patch) => bootConfig({ ui: { ...baseUi(), ...patch } });

test("boot: config subset is validated", () => {
  rejects(bootWith({ config: {} }), /config\.ui/);
  rejects(bootConfig({ ui: {} }), /ui\.port/);
  rejects(bootUi({ port: 70000 }));
  rejects(bootUi({ pairWindowMin: 0 }));
  rejects(bootUi({ maxPairings: 0 }));
  rejects(bootConfig({ remote: { mode: "tunnel" } }), /remote\.mode/);
  rejects(bootConfig({ locale: "english" }), /locale/);
  rejects(bootConfig({ doneRedirect: 5 }), /doneRedirect/);
  const boot = validateBoot(bootConfig({ doneRedirect: "https://example.com/done" }));
  assert.equal(boot.config.doneRedirect, "https://example.com/done");
});

test("boot: site labels are checked for id, length and control characters", () => {
  rejects(bootWith({ siteLabels: { BAD: "x" } }));
  rejects(bootWith({ siteLabels: { alpha: "" } }));
  rejects(bootWith({ siteLabels: { alpha: "a".repeat(101) } }));
  rejects(bootWith({ siteLabels: { alpha: "bad\nlabel" } }));
  const boot = validateBoot(bootWith({ siteLabels: { alpha: "Alpha", beta: "Bêta" } }));
  assert.deepEqual(boot.siteLabels, { alpha: "Alpha", beta: "Bêta" });
});

test("host spec parser accepts host:port and brackets, rejects everything else", () => {
  assert.deepEqual(parseHostSpec("Example.COM:443"), { host: "example.com", port: 443 });
  assert.deepEqual(parseHostSpec("127.0.0.1"), { host: "127.0.0.1", port: null });
  assert.deepEqual(parseHostSpec("[::1]:9341"), { host: "[::1]", port: 9341 });
  assert.deepEqual(parseHostSpec("[fd00::1]"), { host: "[fd00::1]", port: null });
  for (const bad of [
    "",
    " host",
    "host ",
    "http://host",
    "host/path",
    "host:",
    "host:abc",
    "host:0",
    "host:65536",
    "host:1:2",
    "host.",
    "a..b",
    "[::1",
    "[]",
  ]) {
    assert.equal(parseHostSpec(bad), null, bad);
  }
});

test("host allow-list is case-insensitive, port-aware and fail-closed", () => {
  const hosts = ["127.0.0.1", "Example.com:8445", "[::1]:9341"];
  assert.equal(hostAllowed("127.0.0.1", hosts, 9341), true);
  assert.equal(hostAllowed("127.0.0.1:9341", hosts, 9341), true);
  assert.equal(hostAllowed("127.0.0.1:3000", hosts, 9341), false);
  assert.equal(hostAllowed("example.com:8445", hosts, 9341), true);
  assert.equal(hostAllowed("EXAMPLE.COM:8445", hosts, 9341), true);
  assert.equal(hostAllowed("example.com:80", hosts, 9341), false);
  assert.equal(hostAllowed("[::1]:9341", hosts, 9341), true);
  assert.equal(hostAllowed("[::1]:9342", hosts, 9341), false);
  assert.equal(hostAllowed("evil.example:9341", hosts, 9341), false);
  assert.equal(hostAllowed("example.com.", hosts, 9341), false);
  assert.equal(hostAllowed("", hosts, 9341), false);
  assert.equal(hostAllowed(undefined, hosts, 9341), false);
  assert.equal(hostAllowed("127.0.0.1", [], 9341), false);
});
