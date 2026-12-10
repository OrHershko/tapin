import assert from "node:assert/strict";
import test from "node:test";

import {
  createGuardPolicy,
  evaluateNavigation,
  evaluateRequest,
  isPublicAddress,
} from "../../src/gate/guard.mjs";

const policy = createGuardPolicy({
  hostRegexes: [
    /^(?:[a-z0-9-]+\.)*example\.com$/,
    /^xn--bcher-kva\.example$/,
    /^(?:[a-z0-9-]+\.)*shop\.test$/,
  ],
  ssoHosts: ["accounts.example.net", /^(?:[a-z0-9-]+\.)*idp\.test$/],
  allowedFamily: [/^(?:[a-z0-9-]+\.)*cdn\.example\.com$/],
});

/**
 * @param {string} url
 * @param {boolean} isMainFrame
 * @param {string} reason
 */
function blocked(url, isMainFrame, reason) {
  assert.deepEqual(evaluateNavigation(policy, { url, isMainFrame }), {
    allow: false,
    reason,
  });
}

/**
 * @param {string} url
 * @param {boolean} isMainFrame
 */
function allowed(url, isMainFrame) {
  assert.deepEqual(evaluateNavigation(policy, { url, isMainFrame }), {
    allow: true,
    reason: "ok",
  });
}

test("main frame allows only selected-site hosts, including normalised spellings", () => {
  allowed("https://example.com/", true);
  allowed("https://www.example.com/path?q=1", true);
  allowed("https://WWW.Example.COM./", true);
  allowed("https://shop.test/", true);
  allowed("https://bücher.example/", true);
});

test("main frame allows SSO hosts by exact name, parent domain and regex", () => {
  allowed("https://accounts.example.net/", true);
  allowed("https://login.accounts.example.net/", true);
  allowed("https://accounts.example.net./", true);
  allowed("https://idp.test/", true);
  allowed("https://tenant.idp.test/", true);
});

test("main frame refuses every unselected public host", () => {
  blocked("https://evil.com/", true, "host-not-allowed");
  blocked("https://example.com.evil.com/", true, "host-not-allowed");
  blocked("https://notexample.com/", true, "host-not-allowed");
  blocked("https://example.com@evil.com/", true, "userinfo");
});

test("iframes only have to pass the private-host rule", () => {
  allowed("https://anywhere.example.org/", false);
  allowed("https://cdn.other.test/widget", false);
  blocked("https://127.0.0.1/", false, "host-ip-literal");
  blocked("https://foo.local/", false, "host-blocked-suffix");
  blocked("https://intranet/", false, "host-single-label");
});

test("only HTTPS navigations are accepted", () => {
  blocked("http://example.com/", true, "protocol");
  blocked("file:///etc/passwd", true, "protocol");
  blocked("data:text/html,hello", true, "protocol");
  blocked("blob:https://example.com/123", true, "protocol");
  blocked("about:blank", true, "protocol");
  blocked("javascript:alert(1)", true, "protocol");
  blocked("not a url", true, "invalid-url");
});

test("userinfo is refused before any host matching", () => {
  blocked("https://user:pass@example.com/", true, "userinfo");
  blocked("https://user@example.com/", true, "userinfo");
  blocked("https://example.com:secret@127.0.0.1/", true, "userinfo");
});

test("IP literals are refused in every URL spelling", () => {
  for (const url of [
    "https://127.0.0.1/",
    "https://127.1/",
    "https://127.0.0.1./",
    "https://2130706433/",
    "https://0x7f000001/",
    "https://0x7f.1/",
    "https://0177.0.0.1/",
    "https://0177.1/",
    "https://1.1.1.1/",
    "https://[::1]/",
    "https://[::]/",
    "https://[::ffff:127.0.0.1]/",
    "https://[::ffff:7f00:1]/",
    "https://[2001:db8::1]/",
  ]) {
    blocked(url, true, "host-ip-literal");
  }
});

test("loopback, local, internal and tunnel names are refused", () => {
  for (const host of [
    "localhost",
    "LOCALHOST.",
    "foo.localhost",
    "foo.local",
    "foo.internal",
    "host.tailnet.ts.net",
    "random.trycloudflare.com",
    "foo.nip.io",
    "foo.sslip.io",
    "foo.xip.io",
    "foo.localtest.me",
    "foo.lvh.me",
    "printer.lan",
    "router.home.arpa",
  ]) {
    blocked(`https://${host}/`, true, "host-blocked-suffix");
  }
});

test("single-label hosts are refused (search-domain names fail closed)", () => {
  blocked("https://intranet/", true, "host-single-label");
  blocked("https://com/", true, "host-single-label");
});

test("resolved addresses must all be public when provided", () => {
  for (const address of [
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "100.64.0.1",
    "100.127.255.255",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "198.18.0.1",
    "192.0.2.1",
    "198.51.100.7",
    "203.0.113.9",
    "::1",
    "::",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "::ffff:10.0.0.1",
    "::ffff:192.168.1.1",
    "::ffff:169.254.169.254",
    "::ffff:127.0.0.1",
    "2001:db8::1",
    "ff02::1",
  ]) {
    assert.deepEqual(
      evaluateNavigation(policy, {
        url: "https://example.com/",
        isMainFrame: true,
        resolvedAddresses: [address],
      }),
      { allow: false, reason: "address-private" },
      address,
    );
  }
});

test("a private answer anywhere in the set blocks the navigation", () => {
  assert.deepEqual(
    evaluateNavigation(policy, {
      url: "https://example.com/",
      isMainFrame: true,
      resolvedAddresses: [{ address: "93.184.216.34" }, { address: "10.0.0.1" }],
    }),
    { allow: false, reason: "address-private" },
  );
});

test("empty and malformed address sets fail closed", () => {
  for (const resolvedAddresses of [[], [""], ["not-an-ip"], [{}], [null]]) {
    assert.deepEqual(
      evaluateNavigation(policy, {
        url: "https://example.com/",
        isMainFrame: true,
        // @ts-expect-error deliberately malformed input must fail closed
        resolvedAddresses,
      }),
      { allow: false, reason: "address-private" },
    );
  }
});

test("public address sets are accepted, including public IPv4-mapped IPv6", () => {
  for (const address of [
    "93.184.216.34",
    "8.8.8.8",
    "2606:4700:4700::1111",
    "::ffff:8.8.8.8",
    "64:ff9b::8.8.8.8",
    "2002:0808:0808::1",
  ]) {
    assert.deepEqual(
      evaluateNavigation(policy, {
        url: "https://example.com/",
        isMainFrame: true,
        resolvedAddresses: [address],
      }),
      { allow: true, reason: "ok" },
      address,
    );
  }
});

test("isPublicAddress classifies the boundary cases", () => {
  for (const address of ["9.255.255.255", "11.0.0.1", "1.1.1.1", "2606:4700::1"]) {
    assert.equal(isPublicAddress(address), true, address);
  }
  for (const address of [
    "10.0.0.1",
    "127.0.0.1",
    "192.168.1.1",
    "172.16.0.1",
    "169.254.169.254",
    "100.64.0.1",
    "::1",
    "fc00::1",
    "fe80::1",
    "not-an-ip",
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test("evaluateRequest keeps the private-host rule without the main-frame allowlist", () => {
  assert.deepEqual(evaluateRequest(policy, { url: "https://other.test/app.js" }), {
    allow: true,
    reason: "ok",
  });
  assert.deepEqual(evaluateRequest(policy, { url: "http://other.test/app.js" }), {
    allow: true,
    reason: "ok",
  });
  assert.deepEqual(evaluateRequest(policy, { url: "data:image/png;base64,AA==" }), {
    allow: true,
    reason: "ok",
  });
  assert.deepEqual(evaluateRequest(policy, { url: "blob:https://example.com/id" }), {
    allow: true,
    reason: "ok",
  });
  assert.deepEqual(evaluateRequest(policy, { url: "about:blank" }), {
    allow: true,
    reason: "ok",
  });
  assert.deepEqual(evaluateRequest(policy, { url: "about:srcdoc" }), {
    allow: false,
    reason: "protocol",
  });
  assert.deepEqual(evaluateRequest(policy, { url: "file:///etc/passwd" }), {
    allow: false,
    reason: "protocol",
  });
  assert.deepEqual(evaluateRequest(policy, { url: "http://127.0.0.1/x" }), {
    allow: false,
    reason: "host-ip-literal",
  });
  assert.deepEqual(evaluateRequest(policy, { url: "http://foo.internal/x" }), {
    allow: false,
    reason: "host-blocked-suffix",
  });
  assert.deepEqual(evaluateRequest(policy, { url: "http://user@other.test/x" }), {
    allow: false,
    reason: "userinfo",
  });
  assert.deepEqual(
    evaluateRequest(policy, {
      url: "https://other.test/x",
      resolvedAddresses: ["192.168.1.10"],
    }),
    { allow: false, reason: "address-private" },
  );
});

test("policy refuses malformed patterns instead of silently ignoring them", () => {
  // @ts-expect-error runtime hardening for callers that bypass site validation
  assert.throws(() => createGuardPolicy({ hostRegexes: [42] }), TypeError);
});
