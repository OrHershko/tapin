import test from "node:test";
import assert from "node:assert/strict";
import {
  familyHostOk,
  fpHash,
  mergeProfileState,
  parseSites,
  PROFILE_FILE,
  PROFILE_SITE_TAG,
  siteOfCookie,
  siteOfOrigin,
  validFingerprint,
} from "../../src/vault/profile.mjs";

const FAMILIES = {
  alpha: [/(^|\.)example\.com$/],
  beta: [/(^|\.)example\.org$/, /(^|\.)example\.net$/],
  gamma: [/(^|\.)gamma\.test$/],
};
const IDS = ["alpha", "beta", "gamma"];
const FP = {
  navigator: {
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:135.0) Gecko/20100101 Firefox/135.0",
    hardwareConcurrency: 8,
  },
  screen: { width: 1920, height: 1080 },
};

test("siteOfCookie / siteOfOrigin with injected families", () => {
  assert.equal(siteOfCookie(".example.com", FAMILIES), "alpha");
  assert.equal(siteOfCookie("login.example.org", FAMILIES), "beta");
  assert.equal(siteOfCookie("WWW.Example.COM", FAMILIES), "alpha");
  assert.equal(siteOfCookie("i.example.net", FAMILIES), "beta");
  // FQDN spelling: exactly one trailing dot is the same DNS name
  assert.equal(siteOfCookie("example.com.", FAMILIES), "alpha");
  assert.equal(siteOfCookie(".Example.COM.", FAMILIES), "alpha");
  for (const domain of [
    "evil-example.com",
    "example.com.evil.test",
    "example.com..",
    "example.com.evil.test.",
    "accounts.identity.test",
    "example.org.evil.test",
    "",
    undefined,
    null,
  ]) {
    assert.equal(siteOfCookie(domain, FAMILIES), null, String(domain));
  }
  assert.equal(siteOfOrigin("https://www.example.com", FAMILIES), "alpha");
  assert.equal(siteOfOrigin("https://www.example.com:8443", FAMILIES), "alpha");
  assert.equal(siteOfOrigin("https://www.example.com./", FAMILIES), "alpha");
  assert.equal(siteOfOrigin("https://www.example.com../", FAMILIES), null);
  assert.equal(siteOfOrigin("http://www.example.com", FAMILIES), null);
  assert.equal(siteOfOrigin("garbage", FAMILIES), null);
  assert.equal(PROFILE_FILE, "profile.vault");
  assert.equal(PROFILE_SITE_TAG, "profile");
});

test("families have no default: omitting them is a programming error", () => {
  assert.throws(() => siteOfCookie("www.example.com", /** @type {never} */ (undefined)), TypeError);
  assert.throws(
    () => siteOfOrigin("https://www.example.com", /** @type {never} */ (undefined)),
    TypeError,
  );
});

test("parseSites: default all, unique, known, at least one", () => {
  assert.deepEqual(parseSites(undefined, IDS), IDS);
  assert.deepEqual(parseSites(["alpha"], IDS), ["alpha"]);
  assert.deepEqual(parseSites(["beta", "alpha"], IDS), ["beta", "alpha"]);
  for (const bad of [
    [],
    null,
    "alpha",
    ["alpha", "alpha"],
    ["unknown"],
    [1],
    ["alpha", "beta", "gamma", "delta"],
    {},
  ]) {
    assert.equal(parseSites(bad, IDS), null, JSON.stringify(bad));
  }
});

/**
 * @template T
 * @param {T[]} arr
 * @param {string} site
 * @param {(item: T) => string | null} key
 * @returns {T[]}
 */
function ofSite(arr, site, key) {
  return arr.filter((item) => key(item) === site);
}

/** @returns {{base: import("../../src/vault/profile.mjs").ProfileState, current: import("../../src/vault/profile.mjs").ProfileState}} */
function makeMergeFixture() {
  return {
    base: {
      cookies: [
        { name: "b1", value: "old", domain: ".example.com", path: "/", expires: 1 },
        { name: "i1", value: "old", domain: "login.example.org", path: "/" },
        { name: "g1", value: "old", domain: ".gamma.test", path: "/", sameSite: "Lax" },
        { name: "x", value: "foreign", domain: "accounts.identity.test" },
      ],
      origins: [
        { origin: "https://www.example.com", localStorage: [{ name: "a", value: "old" }] },
        { origin: "https://www.example.org", localStorage: [{ name: "b", value: "1" }] },
      ],
      fingerprint: FP,
    },
    current: {
      cookies: [
        { name: "b2", value: "new", domain: "www.example.com", path: "/" },
        { name: "i9", value: "SHOULD-NOT-WIN", domain: ".example.org" },
        { name: "t", value: "x", domain: ".doubleclick.test" },
      ],
      origins: [
        { origin: "https://www.example.com", localStorage: [{ name: "a", value: "new" }] },
        { origin: "https://www.example.org", localStorage: [] },
        { origin: "https://evil.test", localStorage: [] },
      ],
    },
  };
}

test("mergeProfileState: unselected sites byte-for-byte, selected replaced, foreign dropped", () => {
  const { base, current } = makeMergeFixture();
  const before = JSON.stringify(base);
  const merged = mergeProfileState(base, current, ["alpha"], undefined, FAMILIES);
  assert.equal(JSON.stringify(base), before); // base not mutated
  for (const site of ["beta", "gamma"]) {
    assert.equal(
      JSON.stringify(ofSite(merged.cookies, site, (c) => siteOfCookie(c.domain, FAMILIES))),
      JSON.stringify(ofSite(base.cookies ?? [], site, (c) => siteOfCookie(c.domain, FAMILIES))),
      site,
    );
    assert.equal(
      JSON.stringify(ofSite(merged.origins, site, (o) => siteOfOrigin(o.origin, FAMILIES))),
      JSON.stringify(ofSite(base.origins ?? [], site, (o) => siteOfOrigin(o.origin, FAMILIES))),
      site,
    );
  }
  assert.deepEqual(
    ofSite(merged.cookies, "alpha", (c) => siteOfCookie(c.domain, FAMILIES)).map((c) => c.name),
    ["b2"],
  );
  assert.deepEqual(
    ofSite(merged.origins, "alpha", (o) => siteOfOrigin(o.origin, FAMILIES))[0].localStorage,
    [{ name: "a", value: "new" }],
  );
  assert.ok(
    merged.cookies.every((c) => siteOfCookie(c.domain, FAMILIES) !== null) &&
      merged.origins.every((o) => siteOfOrigin(o.origin, FAMILIES) !== null),
  );
  assert.ok(!merged.cookies.some((c) => c.name === "i9"));
  assert.deepEqual(merged.fingerprint, FP);
});

test("mergeProfileState: all selected takes current, given fingerprint wins, empty base is fine", () => {
  const { base, current } = makeMergeFixture();
  const all = mergeProfileState(
    base,
    current,
    ["alpha", "beta", "gamma"],
    { ...FP, screen: { width: 1, height: 1 } },
    FAMILIES,
  );
  assert.deepEqual(
    all.cookies.map((c) => c.name),
    ["b2", "i9"],
  );
  assert.equal(all.fingerprint?.screen.width, 1);
  assert.deepEqual(mergeProfileState(null, null, ["alpha"], undefined, FAMILIES), {
    cookies: [],
    origins: [],
  });
});

test("mergeProfileState: a selected but never-visited origin keeps its localStorage", () => {
  const base = {
    cookies: [],
    origins: [
      { origin: "https://www.example.com", localStorage: [{ name: "a", value: "old" }] },
      { origin: "https://www.example.org", localStorage: [{ name: "b", value: "1" }] },
      { origin: "https://www.gamma.test", localStorage: [{ name: "g", value: "2" }] },
    ],
  };
  // visited: alpha (changed) and beta (emptied). gamma was selected but never visited, so
  // Playwright's storageState() does not list it at all.
  const current = {
    cookies: [],
    origins: [
      { origin: "https://www.example.com", localStorage: [{ name: "a", value: "new" }] },
      { origin: "https://www.example.org", localStorage: [] },
    ],
  };
  const merged = mergeProfileState(base, current, ["alpha", "beta", "gamma"], undefined, FAMILIES);
  const byOrigin = Object.fromEntries(merged.origins.map((o) => [o.origin, o.localStorage]));
  assert.deepEqual(byOrigin["https://www.example.com"], [{ name: "a", value: "new" }]);
  assert.deepEqual(byOrigin["https://www.example.org"], []);
  assert.deepEqual(byOrigin["https://www.gamma.test"], [{ name: "g", value: "2" }]);
  assert.equal(merged.origins.length, 3);
  assert.equal(new Set(merged.origins.map((o) => o.origin)).size, 3);
  // an origin of no known site is still dropped from the base side
  const dirty = mergeProfileState(
    { cookies: [], origins: [{ origin: "https://evil.test", localStorage: [{ name: "x" }] }] },
    { cookies: [], origins: [] },
    ["alpha"],
    undefined,
    FAMILIES,
  );
  assert.deepEqual(dirty.origins, []);
});

test("validFingerprint: shape check", () => {
  assert.equal(validFingerprint(FP), true);
  for (const bad of [
    null,
    undefined,
    "x",
    [],
    {},
    { navigator: {}, screen: {} },
    { navigator: { userAgent: "Chrome/120" }, screen: {} },
    { navigator: FP.navigator },
    { navigator: FP.navigator, screen: "1920x1080" },
    { navigator: { userAgent: 5 }, screen: {} },
  ]) {
    assert.equal(validFingerprint(bad), false);
  }
});

test("fpHash: 8 hex, stable, sensitive to identity fields, null when invalid", () => {
  const hash = fpHash(FP);
  assert.match(String(hash), /^[0-9a-f]{8}$/);
  assert.equal(fpHash(JSON.parse(JSON.stringify(FP))), hash);
  assert.notEqual(fpHash({ ...FP, screen: { width: 1366, height: 768 } }), hash);
  assert.notEqual(fpHash({ ...FP, navigator: { ...FP.navigator, hardwareConcurrency: 4 } }), hash);
  assert.equal(String(fpHash({ navigator: { userAgent: "Firefox/1" }, screen: {} })).length, 8);
  assert.equal(fpHash(null), null);
});

test("familyHostOk: leading/trailing dot, subdomains, no look-alikes", () => {
  const family = [/(^|\.)example\.org$/, /(^|\.)example\.net$/];
  assert.equal(familyHostOk(family, ".example.org"), true);
  assert.equal(familyHostOk(family, "www.example.org"), true);
  assert.equal(familyHostOk(family, "i.example.net"), true);
  assert.equal(familyHostOk(family, "www.example.org."), true);
  assert.equal(familyHostOk(family, ".WWW.EXAMPLE.ORG."), true);
  assert.equal(familyHostOk(family, "www.example.org.."), false);
  assert.equal(familyHostOk(family, "evilexample.org"), false);
  assert.equal(familyHostOk(family, "accounts.identity.test"), false);
  assert.equal(familyHostOk(family, undefined), false);
  assert.equal(familyHostOk([], "www.example.org"), false);
});
