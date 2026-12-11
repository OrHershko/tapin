import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { UsageError } from "../../src/errors.mjs";
import { createRegistry, loadSitesDir } from "../../src/sites/registry.mjs";

const sitesDir = fileURLToPath(new URL("../../sites/", import.meta.url));
const reg = loadSitesDir(sitesDir);

test("the real sites/ dir loads: example + github, both passing the validator", () => {
  assert.deepEqual(
    reg.list().map((s) => s.id),
    ["example", "github"],
  );
  assert.equal(reg.loginUrl("github"), "https://github.com/login");
  assert.equal(reg.loginUrl("example"), "https://example.com/login");
  const gh = reg.get("github");
  assert.equal(gh.family.length, 3);
  assert.ok(gh.family[1].test("cdn.githubassets.com"));
  assert.ok(gh.family[2].test("raw.githubusercontent.com"));
  assert.equal(gh.ssoHosts.length, 0);
});

// Ported from legacy/remote_vault.test.mjs "siteOfCookie / siteOfOrigin" (github family).
test("siteOfCookieDomain matches the legacy siteOfCookie semantics on the github site", () => {
  assert.equal(reg.siteOfCookieDomain(".github.com"), "github");
  assert.equal(reg.siteOfCookieDomain("api.github.com"), "github");
  assert.equal(reg.siteOfCookieDomain("raw.githubusercontent.com"), "github");
  assert.equal(reg.siteOfCookieDomain("cdn.githubassets.com"), "github");
  assert.equal(reg.siteOfCookieDomain("WWW.GitHub.COM"), "github");
  assert.equal(reg.siteOfCookieDomain(".GITHUB.COM"), "github");
  assert.equal(reg.siteOfCookieDomain("github.com."), "github");
  assert.equal(reg.siteOfCookieDomain(".GITHUB.COM."), "github");
  assert.equal(reg.siteOfCookieDomain("example.com"), "example");
  assert.equal(reg.siteOfCookieDomain("sub.example.com"), "example");
  const noMatch = [
    "evilgithub.com",
    "github.com.evil.io",
    "github.com..", // two trailing dots is not a valid FQDN spelling
    "github.com.evil.io.",
    "g\u0456thub.com", // homoglyph (Cyrillic i)
    "xn--githb-3ve.com", // punycode look-alike
    "accounts.google.com",
    "notexample.com",
    "example.com.evil.io",
    "",
    undefined,
    null,
  ];
  for (const d of noMatch) assert.equal(reg.siteOfCookieDomain(d), null, String(d));
});

test("siteOfOrigin matches the legacy siteOfOrigin semantics (https only)", () => {
  assert.equal(reg.siteOfOrigin("https://github.com"), "github");
  assert.equal(reg.siteOfOrigin("https://api.github.com/path?q=1"), "github");
  assert.equal(reg.siteOfOrigin("HTTPS://GITHUB.COM"), "github");
  assert.equal(reg.siteOfOrigin("https://github.com./login"), "github");
  assert.equal(reg.siteOfOrigin("https://example.com"), "example");
  for (const o of [
    "http://github.com",
    "https://github.com.evil.io",
    "https://github.com.evil.io./",
    "https://github.com../",
    "garbage",
    "",
    undefined,
  ]) {
    assert.equal(reg.siteOfOrigin(o), null, String(o));
  }
});

// Ported from legacy "familyHostOk": strip one leading dot, lowercase, strip one trailing
// dot (FQDN form), any family regex matches.
test("familyHostOk semantics: leading/trailing dot stripped, case-insensitive, no look-alikes", () => {
  const fam = reg.familyRegexes(["github"]).github;
  const hostOk = (/** @type {unknown} */ d) =>
    fam.some((r) =>
      r.test(
        String(d ?? "")
          .replace(/^\./, "")
          .toLowerCase()
          .replace(/\.$/, ""),
      ),
    );
  assert.equal(hostOk(".github.com"), true);
  assert.equal(hostOk("www.github.com"), true);
  assert.equal(hostOk("raw.githubusercontent.com"), true);
  assert.equal(hostOk("github.com."), true);
  assert.equal(hostOk(".GITHUB.COM."), true);
  assert.equal(hostOk("evilgithub.com"), false);
  assert.equal(hostOk("accounts.google.com"), false);
  assert.equal(hostOk("github.com.."), false);
  assert.equal(hostOk(undefined), false);
});

// Legacy okHost: ACTIVE_HOSTS.some((h) => h.test(url.hostname)) over the selected sites.
test("hostRegexes reproduce the legacy ACTIVE_HOSTS allow-list check", () => {
  const hosts = reg.hostRegexes(["github"]);
  const okHost = (/** @type {string} */ hostname) => hosts.some((h) => h.test(hostname));
  assert.equal(okHost("github.com"), true);
  assert.equal(okHost("api.github.com"), true);
  assert.equal(okHost("evilgithub.com"), false);
  assert.equal(okHost("github.com.evil.io"), false);
  assert.equal(okHost("example.com"), false);
});

// Legacy navAllowed for SSO: hostname === s || hostname.endsWith("." + s) — expressed in a
// site file as one anchored regex covering the IdP host and its subdomains.
test("ssoHosts regexes reproduce the legacy exact-or-subdomain SSO host check", () => {
  const r = createRegistry([
    {
      id: "alpha",
      label: "Alpha",
      loginUrl: "https://alpha.example.com/login",
      hosts: ["^(?:[a-z0-9-]+\\.)*example\\.com$"],
      family: ["^(?:[a-z0-9-]+\\.)*example\\.com$"],
      ssoHosts: ["^(?:[a-z0-9-]+\\.)*idp\\.example\\.com$"],
    },
  ]);
  const sso = r.ssoHosts(["alpha"]);
  const navAllowed = (/** @type {string} */ hostname) => sso.some((re) => re.test(hostname));
  assert.equal(navAllowed("idp.example.com"), true);
  assert.equal(navAllowed("accounts.idp.example.com"), true);
  assert.equal(navAllowed("evilidp.example.com"), false);
  assert.equal(navAllowed("idp.example.com.evil.io"), false);
  assert.equal(navAllowed("example.com"), false);
  assert.equal(reg.ssoHosts(["example"]).length, 0); // sites with SSO none stay empty
});

// Legacy parseSites: undefined = all keys; unique known keys only. New API: UsageError.
test("parseSiteIds is the registry-validated parseSites (unknown/duplicate -> UsageError)", () => {
  assert.deepEqual(reg.parseSiteIds(undefined), ["example", "github"]);
  assert.deepEqual(reg.parseSiteIds("github"), ["github"]);
  assert.deepEqual(reg.parseSiteIds("example,github"), ["example", "github"]);
  assert.throws(
    () => reg.parseSiteIds("google"),
    (e) => e instanceof UsageError && e.message.includes("example, github"),
  );
  assert.throws(() => reg.parseSiteIds("github,github"), UsageError);
});
