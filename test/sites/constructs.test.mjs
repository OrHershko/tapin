import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ConfigError } from "../../src/errors.mjs";
import { loadSitesDir } from "../../src/sites/registry.mjs";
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

/** @param {string} field @param {string} pattern @returns {Record<string, unknown>} */
const withPattern = (field, pattern) => ({ ...base(), [field]: [pattern] });

/** @param {string} pattern @returns {void} */
function rejectsLookaroundOrBackref(pattern) {
  for (const field of ["hosts", "family", "ssoHosts"]) {
    assert.throws(
      () => validateSite(withPattern(field, pattern)),
      (e) =>
        e instanceof ConfigError &&
        (e.message.includes("lookahead/lookbehind") || e.message.includes("backreferences")),
      `${field} ${pattern}`,
    );
  }
}

test("lookahead and lookbehind are rejected in the source text", () => {
  for (const pattern of ["^(?=a)a$", "^(?!a)b$", "^(?<=a)a$", "^(?<!b)a$", "^(?:a(?=b))+$"]) {
    rejectsLookaroundOrBackref(pattern);
  }
});

test("backreferences are rejected in the source text", () => {
  for (const pattern of ["^(a)\\1$", "^(a)\\2$", "^(?<x>a)\\k<x>$", "^(a|b)\\9(c)$"]) {
    rejectsLookaroundOrBackref(pattern);
  }
});

test("escaped characters and character classes are not false positives", () => {
  const allowed = [
    "^\\(\\?=example\\.com$", // literal "(?=example.com"
    "^[(?=]+$", // a class containing ( ? =
    "^[a(?!b]+$", // class that looks like (?! in the middle
    "^\\\\1$", // escaped backslash followed by a literal 1
    "^[\\\\1]$", // a class with a backslash and a 1
    "^(?<label>[a-z]+\\.example\\.com)$", // a named capturing group is not a backreference
  ];
  for (const pattern of allowed) {
    const site = validateSite(withPattern("ssoHosts", pattern));
    assert.equal(site.ssoHosts[0].source, pattern);
  }
});

test("the ReDoS probe rejects a catastrophic alternation the shape check accepts", () => {
  // `(?:a|aa)+` has no nested quantifier, so it passes the static shape detector; the
  // 253-char adversarial probe is what has to catch the exponential backtracking.
  assert.throws(
    () => validateSite(withPattern("ssoHosts", "^(?:a|aa)+$")),
    (e) => e instanceof ConfigError && e.message.includes("backtracking-prone"),
  );
});

test("the classic nested-quantifier pattern is rejected too", () => {
  assert.throws(
    () => validateSite(withPattern("ssoHosts", "^(?:(?:[a-z0-9]+)+\\.)+example\\.com$")),
    (e) => e instanceof ConfigError && e.message.includes("backtracking-prone"),
  );
});

test("the shipped sites/ directory still passes the probe", () => {
  const dir = fileURLToPath(new URL("../../sites/", import.meta.url));
  const reg = loadSitesDir(dir);
  assert.ok(reg.list().length >= 2);
});
