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
    family: ["^(?:[a-z0-9-]+\\.)*example\\.com$", "^(?:[a-z0-9-]+\\.)*example-cdn\\.com$"],
    ssoHosts: [],
  };
}

/** @param {Record<string, unknown>} o @returns {Record<string, unknown>} */
const clone = (o) => ({ ...o });

/** @param {string} key @returns {(o: Record<string, unknown>) => Record<string, unknown>} */
const drop = (key) => (o) => {
  const c = clone(o);
  delete c[key];
  return c;
};

/** @param {string} key @param {unknown} value @returns {(o: Record<string, unknown>) => Record<string, unknown>} */
const set = (key, value) => (o) => ({ ...o, [key]: value });

test("a valid site passes and is deeply frozen with compiled regexes", () => {
  const site = validateSite(base());
  assert.equal(site.id, "test-site");
  assert.equal(site.label, "Test Site");
  assert.equal(site.loginUrl, "https://login.example.com/signin");
  assert.equal(site.notes, null);
  assert.equal(site.allowPort, false);
  assert.ok(site.hosts[0] instanceof RegExp);
  assert.ok(site.hosts[0].test("api.example.com"));
  assert.ok(!site.hosts[0].test("evilexample.com"));
  assert.equal(site.family.length, 2);
  assert.equal(site.ssoHosts.length, 0);
  assert.ok(Object.isFrozen(site));
  assert.ok(
    Object.isFrozen(site.hosts) && Object.isFrozen(site.family) && Object.isFrozen(site.ssoHosts),
  );
  assert.ok(Object.isFrozen(site.hosts[0]));
  assert.ok(site.hosts[0].test("api.example.com")); // frozen regex still usable
  // idempotent: an already-validated Site (RegExp entries) validates again
  const again = validateSite(site);
  assert.equal(again.id, site.id);
  assert.ok(again.hosts[0] instanceof RegExp);
});

/** @type {[string, (o: Record<string, unknown>) => unknown, ((o: Record<string, unknown>) => unknown) | null][] } */
const VALID_CASES = [
  [
    "allowPort with non-443 port",
    set("loginUrl", "https://example.com:8443/x"),
    set("allowPort", true),
  ],
  ["explicit 443 needs no allowPort", set("loginUrl", "https://example.com:443/x"), null],
  ["notes string", set("notes", "hello"), null],
  ["notes at 500 chars", set("notes", "x".repeat(500)), null],
  ["label at 64 chars", set("label", "x".repeat(64)), null],
  ["id at 32 chars", set("id", "a" + "b".repeat(31)), null],
  ["ssoHosts entries", set("ssoHosts", ["^(?:[a-z0-9-]+\\.)*idp\\.example\\.com$"]), null],
];

test("valid variants: allowPort, explicit 443, notes, ssoHosts, boundary lengths", () => {
  for (const [name, mutate, extra] of VALID_CASES) {
    let obj = /** @type {Record<string, unknown>} */ (mutate(base()));
    if (extra) obj = /** @type {Record<string, unknown>} */ (extra(obj));
    const site = validateSite(obj);
    assert.ok(site.hosts[0] instanceof RegExp, name);
  }
});

/** @type {[string, unknown, string][]} name, value (or mutator), expected message part */
const INVALID_CASES = [
  ["null", null, "plain JSON object"],
  ["array", [], "plain JSON object"],
  ["string", "site", "plain JSON object"],
  ["unknown key", set("extra", 1), 'unknown key "extra"'],
  ["missing hosts", drop("hosts"), 'missing required key "hosts"'],
  ["missing id", drop("id"), 'missing required key "id"'],
  ["missing ssoHosts", drop("ssoHosts"), 'missing required key "ssoHosts"'],
  ["id empty", set("id", ""), "id must match"],
  ["id uppercase", set("id", "Ab"), "id must match"],
  ["id starts with digit", set("id", "1ab"), "id must match"],
  ["id starts with hyphen", set("id", "-ab"), "id must match"],
  ["id single char", set("id", "a"), "id must match"],
  ["id 33 chars", set("id", "a".repeat(33)), "id must match"],
  ["id non-string", set("id", 42), "id must match"],
  ["label empty", set("label", ""), "label must be"],
  ["label 65 chars", set("label", "x".repeat(65)), "label must be"],
  ["label non-string", set("label", 7), "label must be"],
  ["loginUrl not https", set("loginUrl", "http://example.com/x"), "must use https:"],
  ["loginUrl garbage", set("loginUrl", "not a url"), "not a valid URL"],
  ["loginUrl empty", set("loginUrl", ""), "loginUrl must be"],
  ["loginUrl localhost", set("loginUrl", "https://localhost/x"), "not a public hostname"],
  ["loginUrl sub.localhost", set("loginUrl", "https://a.localhost/x"), "not a public hostname"],
  ["loginUrl ipv4", set("loginUrl", "https://127.0.0.1/x"), "not a public hostname"],
  ["loginUrl ipv4 hex form", set("loginUrl", "https://0x7f000001/x"), "not a public hostname"],
  ["loginUrl ipv4 decimal form", set("loginUrl", "https://2130706433/x"), "not a public hostname"],
  ["loginUrl private ipv4", set("loginUrl", "https://10.0.0.1/x"), "not a public hostname"],
  ["loginUrl ipv6", set("loginUrl", "https://[::1]/x"), "not a public hostname"],
  ["loginUrl userinfo", set("loginUrl", "https://user@example.com/x"), "userinfo"],
  ["loginUrl user:pass", set("loginUrl", "https://u:p@example.com/x"), "userinfo"],
  [
    "loginUrl non-443 port",
    set("loginUrl", "https://example.com:8443/x"),
    'requires "allowPort": true',
  ],
  ["loginUrl single label", set("loginUrl", "https://intranet/x"), "not a public hostname"],
  ["loginUrl trailing dot", set("loginUrl", "https://example.com./x"), "not a public hostname"],
  ["allowPort non-boolean", set("allowPort", "yes"), "allowPort must be a boolean"],
  ["notes 501 chars", set("notes", "x".repeat(501)), "notes must be"],
  ["notes non-string", set("notes", 5), "notes must be"],
  ["hosts not array", set("hosts", "x"), "hosts must be an array"],
  ["hosts empty", set("hosts", []), "hosts must not be empty"],
  ["hosts entry non-string", set("hosts", [42]), "regex strings"],
  ["hosts unanchored", set("hosts", ["example\\.com"]), "must be anchored"],
  ["hosts unanchored end", set("hosts", ["^example\\.com"]), "must be anchored"],
  ["hosts does not compile", set("hosts", ["^([a-z$"]), "does not compile"],
  ["hosts too long", set("hosts", ["^" + "a".repeat(199) + "$"]), "1..200 chars"],
  ["family empty", set("family", []), "family must not be empty"],
  ["family not array", set("family", 1), "family must be an array"],
  ["family misses login host", set("family", ["^other\\.com$"]), "not matched by any family regex"],
  ["ssoHosts not array", set("ssoHosts", "x"), "ssoHosts must be an array"],
  ["regex with flags (RegExp input)", set("hosts", [/^example\.com$/i]), "must not have flags"],
];

test("invalid sites are rejected with ConfigError naming the rule", () => {
  for (const [name, value, part] of INVALID_CASES) {
    const obj = typeof value === "function" ? value(base()) : value;
    assert.throws(
      () => validateSite(obj),
      (e) => e instanceof ConfigError && e.message.includes(part),
      name,
    );
  }
});

test("every forbidden host string is rejected in any regex field", () => {
  const forbidden = [
    "localhost",
    "127.0.0.1",
    "10.0.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "[::1]",
    "0x7f000001",
    "2130706433",
  ];
  for (const bad of forbidden) {
    const pattern = "^" + bad.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$";
    for (const field of ["hosts", "family", "ssoHosts"]) {
      const obj = set(field, [pattern])(base());
      assert.throws(
        () => validateSite(obj),
        (e) => e instanceof ConfigError && e.message.includes(`must not match "${bad}"`),
        `${field} ${pattern}`,
      );
    }
  }
});

/**
 * Every host string a site pattern must never match (PLAN §5.2): RFC1918, CGNAT, link-local,
 * loopback, unspecified and broadcast IPv4, plus IPv6 loopback/ULA/link-local/mapped forms.
 * The schema checks both the raw host and the `https://<host>/` origin form.
 */
const IPV4_SAMPLES = [
  "10.0.0.0",
  "10.0.0.1",
  "10.1.2.3",
  "10.20.30.40",
  "10.255.255.255",
  "172.16.0.0",
  "172.16.0.1",
  "172.17.0.1",
  "172.20.30.40",
  "172.29.19.20",
  "172.31.255.255",
  "192.168.0.0",
  "192.168.0.1",
  "192.168.5.5",
  "192.168.255.255",
  "100.64.0.0",
  "100.64.0.1",
  "100.100.1.1",
  "100.127.255.255",
  "169.254.0.0",
  "169.254.0.1",
  "169.254.169.254",
  "169.254.255.255",
  "127.0.0.0",
  "127.0.0.1",
  "127.0.0.2",
  "127.1.2.3",
  "127.255.255.255",
  "0.0.0.0",
  "0.1.2.3",
  "0.255.255.255",
  "255.255.255.255",
];

const IPV6_SAMPLES = [
  "::",
  "0:0:0:0:0:0:0:0",
  "::1",
  "0:0:0:0:0:0:0:1",
  "fc00::",
  "fc00::1",
  "fd12:3456:789a::1",
  "fdff:ffff::1",
  "fe80::",
  "fe80::1",
  "febf::1",
  "::ffff:127.0.0.1",
  "::ffff:7f00:1",
  "::ffff:192.168.1.1",
  "::ffff:10.0.0.1",
  "::127.0.0.1",
];

/**
 * @param {string} host
 * @returns {string} The URL origin form of the host (IPv6 gets brackets).
 */
function originOf(host) {
  if (host.startsWith("[")) return `https://${host}/`;
  return host.includes(":") ? `https://[${host}]/` : `https://${host}/`;
}

/** @param {string} text @returns {string} */
function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const FORBIDDEN_CORPUS = [
  ...new Set(
    [...IPV4_SAMPLES, ...IPV6_SAMPLES, ...IPV6_SAMPLES.map((h) => `[${h}]`)].flatMap((host) => [
      host,
      originOf(host),
    ]),
  ),
];

test("private IP literal patterns are rejected in every field, raw host and origin form", () => {
  for (const host of FORBIDDEN_CORPUS) {
    const pattern = `^${escapeRegex(host)}$`;
    for (const field of ["hosts", "family", "ssoHosts"]) {
      assert.throws(
        () => validateSite(set(field, [pattern])(base())),
        (e) =>
          e instanceof ConfigError && e.message.includes(`${field} regex must not match "${host}"`),
        `${field} ${pattern}`,
      );
    }
  }
});

test("private IP range patterns (not just exact addresses) are rejected", () => {
  const ranges = [
    "^10\\.\\d+\\.\\d+\\.\\d+$",
    "^172\\.(?:1[6-9]|2\\d|3[01])\\.\\d+\\.\\d+$",
    "^192\\.168\\.\\d+\\.\\d+$",
    "^100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.\\d+\\.\\d+$",
    "^169\\.254\\.\\d+\\.\\d+$",
    "^127\\.\\d+\\.\\d+\\.\\d+$",
    "^0\\.\\d+\\.\\d+\\.\\d+$",
  ];
  for (const pattern of ranges) {
    assert.throws(
      () => validateSite(set("hosts", [pattern])(base())),
      (e) => e instanceof ConfigError && e.message.includes("must not match"),
      pattern,
    );
  }
});

test("control characters in label/notes are rejected with the site file path", () => {
  const where = "/tmp/sites/bad-control.json";
  const bad = [
    ["label", "A\nB"],
    ["label", "A\u0007B"],
    ["label", "A\u007fB"],
    ["label", "A\u0085B"],
    ["notes", "line\nbreak"],
    ["notes", "bell\u0007"],
  ];
  for (const [field, value] of bad) {
    assert.throws(
      () => validateSite(set(field, value)(base()), where),
      (e) =>
        e instanceof ConfigError &&
        e.message.includes(where) &&
        e.message.includes(field) &&
        e.message.includes("control character"),
      `${field} ${JSON.stringify(value)}`,
    );
  }
});

test("normal Unicode labels and notes (imported from locales) are still accepted", () => {
  const labels = ["GitHub", "Café ☕", "日本語", "A B", "emoji 🚀", "a-b_c.d"];
  for (const label of labels) {
    const site = validateSite(set("label", label)(base()));
    assert.equal(site.label, label);
  }
  const notes = "A note with accents, CJK 日本語 and an emoji 🚀.";
  assert.equal(validateSite(set("notes", notes)(base())).notes, notes);
});

test("a regex matching localhost via a wildcard is rejected too", () => {
  assert.throws(
    () => validateSite(set("hosts", ["^.*localhost$"])(base())),
    (e) => e instanceof ConfigError && e.message.includes('must not match "localhost"'),
  );
  assert.throws(
    () => validateSite(set("ssoHosts", ["^(?:[a-z0-9-]+\\.)*localhost$"])(base())),
    (e) => e instanceof ConfigError,
  );
});
