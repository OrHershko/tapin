import assert from "node:assert/strict";
import test from "node:test";

import { ConfigError, UsageError } from "../../src/errors.mjs";
import { createRegistry } from "../../src/sites/registry.mjs";

/** @returns {Record<string, unknown>} raw site alpha (example.com family + IdP) */
function alpha() {
  return {
    id: "alpha",
    label: "Alpha",
    loginUrl: "https://alpha.example.com/login",
    hosts: ["^(?:[a-z0-9-]+\\.)*example\\.com$"],
    family: ["^(?:[a-z0-9-]+\\.)*example\\.com$", "^(?:[a-z0-9-]+\\.)*example-cdn\\.com$"],
    ssoHosts: ["^(?:[a-z0-9-]+\\.)*idp\\.example\\.com$"],
  };
}

/** @returns {Record<string, unknown>} raw site beta (beta.test, no SSO) */
function beta() {
  return {
    id: "beta",
    label: "Beta",
    loginUrl: "https://beta.test/login",
    hosts: ["^beta\\.test$"],
    family: ["^beta\\.test$"],
    ssoHosts: [],
  };
}

/** @returns {import("../../src/sites/registry.mjs").Registry} */
const reg = () => createRegistry([alpha(), beta()]);

test("list() returns frozen summaries in load order", () => {
  const list = reg().list();
  assert.deepEqual(
    list.map((s) => s.id),
    ["alpha", "beta"],
  );
  assert.deepEqual(list[0], {
    id: "alpha",
    label: "Alpha",
    loginUrl: "https://alpha.example.com/login",
  });
  assert.ok(Object.isFrozen(list) && Object.isFrozen(list[0]));
});

test("get()/loginUrl() return the frozen site; unknown id -> UsageError listing known ids", () => {
  const r = reg();
  assert.equal(r.get("alpha").id, "alpha");
  assert.ok(Object.isFrozen(r.get("alpha")));
  assert.equal(r.loginUrl("beta"), "https://beta.test/login");
  for (const call of [
    () => r.get("nope"),
    () => r.loginUrl("nope"),
    // @ts-expect-error intentional non-string id
    () => r.get(42),
  ]) {
    assert.throws(call, (e) => e instanceof UsageError && e.message.includes("alpha, beta"));
  }
});

test("hostRegexes()/ssoHosts() return flat frozen RegExp lists (all ids when omitted)", () => {
  const r = reg();
  const all = r.hostRegexes();
  assert.equal(all.length, 2);
  assert.ok(all.every((x) => x instanceof RegExp));
  assert.ok(Object.isFrozen(all));
  const betaOnly = r.hostRegexes(["beta"]);
  assert.equal(betaOnly.length, 1);
  assert.ok(betaOnly[0].test("beta.test"));
  assert.ok(Object.isFrozen(betaOnly));
  const sso = r.ssoHosts(["alpha"]);
  assert.equal(sso.length, 1);
  assert.ok(Object.isFrozen(sso));
  assert.ok(r.ssoHosts().length === 1 && r.ssoHosts(["beta"]).length === 0);
  assert.throws(() => r.hostRegexes(["nope"]), UsageError);
  assert.throws(
    () => r.hostRegexes(["alpha", "alpha"]),
    (e) => e instanceof UsageError && e.message.includes("duplicate"),
  );
  // @ts-expect-error intentional non-array ids
  assert.throws(() => r.hostRegexes("alpha"), UsageError);
});

test("familyRegexes() returns the frozen Record<id, RegExp[]> shape the vault expects", () => {
  const r = reg();
  const all = r.familyRegexes();
  assert.deepEqual(Object.keys(all), ["alpha", "beta"]);
  assert.ok(all.alpha.every((x) => x instanceof RegExp));
  assert.ok(Object.isFrozen(all) && Object.isFrozen(all.alpha));
  const one = r.familyRegexes(["beta"]);
  assert.deepEqual(Object.keys(one), ["beta"]);
  assert.throws(() => r.familyRegexes(["nope"]), UsageError);
});

test("siteOfCookieDomain: leading dot ignored, one trailing dot ignored, look-alikes rejected", () => {
  const r = reg();
  assert.equal(r.siteOfCookieDomain(".example.com"), "alpha");
  assert.equal(r.siteOfCookieDomain("api.example.com"), "alpha");
  assert.equal(r.siteOfCookieDomain("cdn.example-cdn.com"), "alpha");
  assert.equal(r.siteOfCookieDomain("WWW.Example.COM"), "alpha");
  assert.equal(r.siteOfCookieDomain(".beta.test"), "beta");
  assert.equal(r.siteOfCookieDomain("beta.test"), "beta");
  // FQDN form: `github.com.` is the same DNS name as `github.com`
  assert.equal(r.siteOfCookieDomain("example.com."), "alpha");
  assert.equal(r.siteOfCookieDomain(".EXAMPLE.COM."), "alpha");
  assert.equal(r.siteOfCookieDomain("api.example.com."), "alpha");
  for (const d of [
    "notexample.com",
    "example.com.evil.io",
    "example.com..", // two trailing dots is not a valid FQDN spelling
    "example.com.evil.io.",
    ".",
    "..",
    "",
    undefined,
    null,
    0,
  ]) {
    assert.equal(r.siteOfCookieDomain(d), null, String(d));
  }
});

test("siteOfOrigin: https origins only, attributed by hostname (one trailing dot ignored)", () => {
  const r = reg();
  assert.equal(r.siteOfOrigin("https://api.example.com/x"), "alpha");
  assert.equal(r.siteOfOrigin("https://beta.test"), "beta");
  assert.equal(r.siteOfOrigin("HTTPS://BETA.TEST"), "beta");
  assert.equal(r.siteOfOrigin("https://beta.test./"), "beta");
  assert.equal(r.siteOfOrigin("https://api.example.com./x"), "alpha");
  for (const o of [
    "http://beta.test",
    "https://example.com.evil.io",
    "https://example.com.evil.io.",
    "https://beta.test../",
    "garbage",
    "",
    undefined,
  ]) {
    assert.equal(r.siteOfOrigin(o), null, String(o));
  }
});

test("parseSiteIds: csv -> frozen ids; undefined -> all; errors list the known ids", () => {
  const r = reg();
  assert.deepEqual(r.parseSiteIds(undefined), ["alpha", "beta"]);
  assert.ok(Object.isFrozen(r.parseSiteIds(undefined)));
  assert.deepEqual(r.parseSiteIds("beta,alpha"), ["beta", "alpha"]);
  assert.deepEqual(r.parseSiteIds(" alpha ,  beta "), ["alpha", "beta"]);
  assert.ok(Object.isFrozen(r.parseSiteIds("alpha")));
  assert.throws(
    () => r.parseSiteIds("nope"),
    (e) => e instanceof UsageError && e.message.includes("alpha, beta"),
  );
  assert.throws(
    () => r.parseSiteIds("alpha,alpha"),
    (e) => e instanceof UsageError && e.message.includes("duplicate"),
  );
  assert.throws(() => r.parseSiteIds(""), UsageError);
  assert.throws(() => r.parseSiteIds(","), UsageError);
  // @ts-expect-error intentional non-string csv
  assert.throws(() => r.parseSiteIds(42), UsageError);
});

test("createRegistry rejects non-arrays, invalid sites and duplicate ids with ConfigError", () => {
  // @ts-expect-error intentional non-array argument
  assert.throws(() => createRegistry("x"), ConfigError);
  assert.throws(
    () => createRegistry([alpha(), alpha()]),
    (e) => e instanceof ConfigError && e.message.includes('duplicate site id "alpha"'),
  );
  assert.throws(
    () => createRegistry([{ ...alpha(), hosts: ["unanchored"] }]),
    (e) => e instanceof ConfigError && e.message.includes("site #0"),
  );
});

test("the registry object itself is frozen", () => {
  assert.ok(Object.isFrozen(reg()));
});
