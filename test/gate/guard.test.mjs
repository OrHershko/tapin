import assert from "node:assert/strict";
import test from "node:test";

import {
  createGuardPolicy,
  evaluateFrameDocument,
  evaluateNavigation,
  evaluateRequest,
  isPublicAddress,
} from "../../src/gate/guard.mjs";
import { BLOCKED_NAMES, IP_LITERAL_URLS, PRIVATE_IPV4, PRIVATE_IPV6 } from "./url-table.mjs";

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

test("exactly one trailing dot is the same FQDN host; two dots stay invalid", () => {
  allowed("https://example.com./", true);
  allowed("https://www.example.com./path", true);
  blocked("https://example.com../", true, "host-invalid");
  blocked("https://example.com.../", true, "host-invalid");
  blocked("https://evil.com./", true, "host-not-allowed");
  blocked("https://example.com.evil.com./", true, "host-not-allowed");
});

test("trailing-dot spellings of blocked hosts stay blocked", () => {
  blocked("https://localhost./", true, "host-blocked-suffix");
  blocked("https://foo.local./", true, "host-blocked-suffix");
  blocked("https://127.0.0.1./", true, "host-ip-literal");
  blocked("https://[::1]./", true, "invalid-url");
});

test("iframes only have to pass the private-host rule", () => {
  allowed("https://anywhere.example.org/", false);
  allowed("https://anywhere.example.org./", false);
  allowed("https://cdn.other.test/widget", false);
  blocked("https://127.0.0.1/", false, "host-ip-literal");
  blocked("https://foo.local/", false, "host-blocked-suffix");
  blocked("https://foo.local./", false, "host-blocked-suffix");
  blocked("https://foo.local../", false, "host-invalid");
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
  for (const url of IP_LITERAL_URLS) {
    blocked(url, true, "host-ip-literal");
  }
});

test("loopback, local, internal and tunnel names are refused", () => {
  for (const host of BLOCKED_NAMES) {
    blocked(`https://${host}/`, true, "host-blocked-suffix");
  }
});

test("single-label hosts are refused (search-domain names fail closed)", () => {
  blocked("https://intranet/", true, "host-single-label");
  blocked("https://com/", true, "host-single-label");
});

test("resolved addresses must all be public when provided", () => {
  for (const address of [...PRIVATE_IPV4, ...PRIVATE_IPV6]) {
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

test("isPublicAddress refuses Teredo (2001::/32), matching the PAC", () => {
  assert.equal(isPublicAddress("2001:0:4136:e378:8000:63bf:3fff:fdd2"), false);
  assert.equal(isPublicAddress("2001:0000:4136:e378:8000:63bf:3fff:fdd2"), false);
  assert.equal(isPublicAddress("2001:4860:4860::8888"), true, "public 2001:4860::/32 stays public");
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

test("iframe documents: https to any public host is allowed, http is denied (I4 gap fix)", () => {
  // The threat-model gap was that iframe documents went through evaluateRequest, which
  // allowed http:/data:/blob:. An iframe DOCUMENT now gets the conservative I4 reading:
  assert.deepEqual(evaluateFrameDocument(policy, { url: "https://public.example.org/" }), {
    allow: true,
    reason: "ok",
  });
  assert.deepEqual(evaluateFrameDocument(policy, { url: "https://cdn.other.test/widget" }), {
    allow: true,
    reason: "ok",
  });
  assert.deepEqual(evaluateFrameDocument(policy, { url: "http://example.com/" }), {
    allow: false,
    reason: "protocol",
  });
  assert.deepEqual(evaluateFrameDocument(policy, { url: "http://public.example.org/" }), {
    allow: false,
    reason: "protocol",
  });
  assert.deepEqual(evaluateFrameDocument(policy, { url: "file:///etc/passwd" }), {
    allow: false,
    reason: "protocol",
  });
  // iframes are NOT restricted to the selected sites, but private hosts still fail:
  assert.deepEqual(evaluateFrameDocument(policy, { url: "https://127.0.0.1/" }), {
    allow: false,
    reason: "host-ip-literal",
  });
  assert.deepEqual(evaluateFrameDocument(policy, { url: "https://foo.internal/" }), {
    allow: false,
    reason: "host-blocked-suffix",
  });
  assert.deepEqual(evaluateFrameDocument(policy, { url: "https://user@public.example.org/" }), {
    allow: false,
    reason: "userinfo",
  });
  assert.deepEqual(
    evaluateFrameDocument(policy, {
      url: "https://public.example.org/",
      resolvedAddresses: ["10.0.0.1"],
    }),
    { allow: false, reason: "address-private" },
  );
});

test("iframe documents: data:, blob: and about:blank keep the local-document rules", () => {
  // data: carries no network destination and stays allowed, exactly as the subresource rule
  // already distinguished it:
  assert.deepEqual(evaluateFrameDocument(policy, { url: "data:text/html,<p>x</p>" }), {
    allow: true,
    reason: "ok",
  });
  // about:blank is the same-origin blank document; other about: URLs stay denied:
  assert.deepEqual(evaluateFrameDocument(policy, { url: "about:blank" }), {
    allow: true,
    reason: "ok",
  });
  assert.deepEqual(evaluateFrameDocument(policy, { url: "about:srcdoc" }), {
    allow: false,
    reason: "protocol",
  });
  // a blob: URL is same-origin with its creator by construction and embeds that origin in
  // the URL itself: it must be an https public host (checked here, no new engine signal):
  assert.deepEqual(evaluateFrameDocument(policy, { url: "blob:https://public.example.org/id" }), {
    allow: true,
    reason: "ok",
  });
  assert.deepEqual(evaluateFrameDocument(policy, { url: "blob:http://example.com/id" }), {
    allow: false,
    reason: "protocol",
  });
  assert.deepEqual(evaluateFrameDocument(policy, { url: "blob:file:///id" }), {
    allow: false,
    reason: "protocol",
  });
  assert.deepEqual(evaluateFrameDocument(policy, { url: "blob:not-a-url" }), {
    allow: false,
    reason: "invalid-url",
  });
  assert.deepEqual(evaluateFrameDocument(policy, { url: "blob:https://127.0.0.1/id" }), {
    allow: false,
    reason: "host-ip-literal",
  });
  assert.deepEqual(evaluateFrameDocument(policy, { url: "not a url" }), {
    allow: false,
    reason: "invalid-url",
  });
});

test("subresources keep their current rules: plain http to public hosts, data:/blob:", () => {
  // pinned unchanged: only iframe DOCUMENTS got stricter, subresources did not
  assert.deepEqual(evaluateRequest(policy, { url: "http://public.example.org/app.js" }), {
    allow: true,
    reason: "ok",
  });
  assert.deepEqual(evaluateRequest(policy, { url: "http://example.com/app.js" }), {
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
});

test("evaluateRequest keeps the private-host rule without the main-frame allowlist", () => {
  assert.deepEqual(evaluateRequest(policy, { url: "https://other.test/app.js" }), {
    allow: true,
    reason: "ok",
  });
  assert.deepEqual(evaluateRequest(policy, { url: "https://other.test./app.js" }), {
    allow: true,
    reason: "ok",
  });
  assert.deepEqual(evaluateRequest(policy, { url: "https://other.test../app.js" }), {
    allow: false,
    reason: "host-invalid",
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
