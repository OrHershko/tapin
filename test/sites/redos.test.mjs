import assert from "node:assert/strict";
import test from "node:test";

import { ConfigError } from "../../src/errors.mjs";
import { validateSite } from "../../src/sites/schema.mjs";

/** @returns {Record<string, unknown>} a valid raw site object */
function base() {
  return {
    id: "test-site",
    label: "Test Site",
    loginUrl: "https://login.example.com/signin",
    hosts: ["^(?:[a-z0-9-]+\\.)*example\\.com$"],
    family: ["^(?:[a-z0-9-]+\\.)*example\\.com$"],
    ssoHosts: [],
  };
}

/** @param {string} pattern @returns {Record<string, unknown>} site with the pattern in ssoHosts */
const withSso = (pattern) => ({ ...base(), ssoHosts: [pattern] });

/** @param {string} pattern @returns {Record<string, unknown>} site with the pattern in hosts */
const withHosts = (pattern) => ({ ...base(), hosts: [pattern] });

// Nested-quantifier shapes: a quantified group whose body holds a quantified atom that is not
// anchored by a disjoint mandatory follower, or that can match empty.
const REJECTED = [
  "^(a+)+$",
  "^(a*)*$",
  "^(.*)*$",
  "^((a+))+$",
  "^(a?)+$",
  "^(\\w+\\s*)+$",
  "^(a{2,})+$",
  "^(?:x+)+$",
  "^(?:[a-z]+)+$",
  "^(a+b*)+$",
  "^(?:[\\u0000-\\uffff]+a)*$",
  "^(?:.*x)+$",
  "^(x+(?:a|b))+$",
];

// Safe shapes that must stay valid, including the PLAN 5.2 subdomain pattern.
const ALLOWED = [
  "^(?:[a-z0-9-]+\\.)*example\\.com$",
  "^(?:[a-z0-9-]+\\.)*example-cdn\\.com$",
  "^example\\.com$",
  "^(a|b)+$",
  "^(ab|cd)+$",
  "^(?:ab){2}$",
  "^.*x$",
  "^[^a]+x$",
  "^[]a]+$",
  "^\\(a\\)+$",
  "^(?:x{2,3})y$",
  "^\\d+x$",
  "^\\w+x$",
  "^\\s+x$",
  "^(?:.*x)y$",
  "^(?:[a-z0-9-]+\\.)*idp\\.example\\.com$",
];

test("ReDoS-prone patterns are rejected in every regex field", () => {
  for (const pattern of REJECTED) {
    for (const make of [withSso, withHosts]) {
      // some shapes (e.g. ^(.*)*$) trip the forbidden-host rule first; both are ConfigErrors
      assert.throws(() => validateSite(make(pattern)), ConfigError, pattern);
    }
  }
});

test("the rejection reason names the backtracking problem", () => {
  for (const pattern of ["^(a+)+$", "^((a+))+$", "^(a{2,})+$", "^(?:x+)+$"]) {
    assert.throws(
      () => validateSite(withSso(pattern)),
      (e) => e instanceof ConfigError && e.message.includes("backtracking-prone"),
      pattern,
    );
  }
});

test("safe patterns are accepted and compile", () => {
  for (const pattern of ALLOWED) {
    const site = validateSite(withSso(pattern));
    assert.ok(site.ssoHosts[0] instanceof RegExp, pattern);
    assert.equal(site.ssoHosts[0].source, pattern);
  }
});

test("the PLAN 5.2 example family pattern passes and matches subdomains only", () => {
  const site = validateSite({
    ...base(),
    hosts: ["^(?:[a-z0-9-]+\\.)*github\\.com$"],
    family: ["^(?:[a-z0-9-]+\\.)*github\\.com$", "^(?:[a-z0-9-]+\\.)*githubassets\\.com$"],
    loginUrl: "https://github.com/login",
  });
  const [re] = site.hosts;
  assert.ok(re.test("github.com"));
  assert.ok(re.test("api.github.com"));
  assert.ok(re.test("a.b.github.com"));
  assert.ok(!re.test("evilgithub.com"));
  assert.ok(!re.test("github.com.evil.io"));
  assert.ok(!re.test("github.com."));
  assert.ok(site.family[1].test("cdn.githubassets.com"));
});
