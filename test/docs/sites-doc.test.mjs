import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { ConfigError } from "../../src/errors.mjs";
import { createRegistry } from "../../src/sites/registry.mjs";
import { validateSite } from "../../src/sites/schema.mjs";

const DOC = new URL("../../docs/sites.md", import.meta.url);
const BEGIN = "<!-- BEGIN SITE EXAMPLE -->";
const END = "<!-- END SITE EXAMPLE -->";

/** @returns {Record<string, unknown>} the worked example from docs/sites.md */
function docExample() {
  // A CRLF checkout (git autocrlf) must parse exactly like the LF one.
  const markdown = fs.readFileSync(DOC, "utf8").replaceAll("\r\n", "\n");
  const begin = markdown.indexOf(BEGIN);
  const end = markdown.indexOf(END);
  assert.notEqual(begin, -1, "example BEGIN marker present");
  assert.notEqual(end, -1, "example END marker present");
  const block = /```json\n([\s\S]*?)```/.exec(markdown.slice(begin, end));
  assert.ok(block, "a json code block exists between the example markers");
  return JSON.parse(/** @type {string} */ (block[1]));
}

test("the worked site example in docs/sites.md validates and behaves as documented", () => {
  const example = docExample();
  const site = validateSite(example, "docs/sites.md example");
  assert.equal(site.id, "acme");
  // hosts: only the app host is a navigable main-frame host
  assert.ok(site.hosts[0].test("app.acme.example.com"));
  assert.ok(!site.hosts[0].test("cdn.acme.example.com"), "cdn host is not in hosts");
  // family: every acme subdomain shares the session
  assert.ok(site.family[0].test("app.acme.example.com"));
  assert.ok(site.family[0].test("cdn.acme.example.com"));
  assert.ok(!site.family[0].test("acme.example.com.evil.io"));
  // ssoHosts: the IdP host
  assert.ok(site.ssoHosts[0].test("idp.example.com"));
  assert.ok(!site.ssoHosts[0].test("example.com"));
  const registry = createRegistry([site]);
  assert.equal(registry.siteOfCookieDomain(".ACME.Example.COM"), "acme");
  assert.equal(registry.siteOfOrigin("https://app.acme.example.com"), "acme");
  assert.equal(
    registry.siteOfOrigin("http://app.acme.example.com"),
    null,
    "http origins do not count",
  );
  assert.equal(registry.siteOfCookieDomain("other.example.net"), null);
  assert.deepEqual(registry.parseSiteIds("acme"), ["acme"]);
});

test("the schema rules documented in docs/sites.md are enforced by validateSite", () => {
  const base = docExample();
  /** @param {string[]} hosts @returns {Record<string, unknown>} */
  const withHosts = (hosts) => ({ ...base, hosts });
  // anchored, no forbidden hosts, no backtracking-prone shapes
  assert.throws(
    () => validateSite(withHosts(["app\\.acme\\.example\\.com"])),
    ConfigError,
    "unanchored",
  );
  assert.throws(() => validateSite(withHosts(["^localhost$"])), /must not match/, "localhost");
  assert.throws(
    () => validateSite(withHosts(["^(a+)+$"])),
    /backtracking-prone/,
    "nested quantifiers",
  );
  assert.throws(
    () => validateSite({ ...base, unknownKey: 1 }),
    /unknown key/,
    "unknown keys rejected",
  );
  assert.throws(
    () => validateSite({ ...base, loginUrl: "http://app.acme.example.com/login" }),
    /https:/,
    "http loginUrl",
  );
  assert.throws(
    () => validateSite({ ...base, loginUrl: "https://app.acme.example.com:8443/login" }),
    /allowPort/,
    "non-443 port needs allowPort",
  );
  assert.throws(
    () => validateSite({ ...base, loginUrl: "https://app.other.example.org/login" }),
    /family/,
    "loginUrl host must be in family",
  );
  // the documented subdomain shape stays valid
  const ok = validateSite(withHosts(["^(?:[a-z0-9-]+\\.)*acme\\.example\\.com$"]));
  assert.ok(ok.hosts[0].test("a.b.acme.example.com"));
});
