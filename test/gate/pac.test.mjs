import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { buildPac, pacDataUrl } from "../../src/gate/pac.mjs";
import { createGuardPolicy } from "../../src/gate/guard.mjs";

const policy = createGuardPolicy({ hostRegexes: [/^(?:[a-z0-9-]+\.)*example\.com$/] });
const PAC = buildPac(policy);

/**
 * @param {string} ip
 * @returns {number}
 */
function ipv4ToInt(ip) {
  const parts = ip.split(".").map(Number);
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

/**
 * Minimal standard-compliant PAC environment. `isInNet` deliberately throws for IPv6:
 * the PAC must classify IPv6 answers by hand (legacy note, PLAN §4/I4).
 *
 * @param {Record<string, string | null>} dns
 * @param {{ inNetCalls?: string[] }} [track]
 */
function pacEnvironment(dns, track = {}) {
  const sandbox = {
    dnsResolve: (/** @type {string} */ host) => dns[host.toLowerCase()] ?? null,
    isPlainHostName: (/** @type {string} */ host) => !host.includes("."),
    isInNet: (
      /** @type {string} */ ip,
      /** @type {string} */ pattern,
      /** @type {string} */ mask,
    ) => {
      if (ip.includes(":")) throw new Error(`isInNet called with IPv6: ${ip}`);
      track.inNetCalls?.push(ip);
      const value = ipv4ToInt(ip);
      const base = ipv4ToInt(pattern);
      const bits = ipv4ToInt(mask);
      return (value & bits) >>> 0 === (base & bits) >>> 0;
    },
  };
  const find = vm.runInNewContext(`${PAC}\nFindProxyForURL`, sandbox);
  return /** @type {(url: string, host: string) => string} */ (find);
}

/**
 * @param {string} url
 * @param {Record<string, string | null>} [dns]
 * @param {{ inNetCalls?: string[] }} [track]
 */
function proxyFor(url, dns = {}, track) {
  const host = new URL(url).hostname;
  return pacEnvironment(dns, track)(url, host);
}

const DEAD = "PROXY 127.0.0.1:9";
const DIRECT = "DIRECT";

test("private names and IP literals go to the dead proxy before DNS", () => {
  for (const url of [
    "https://localhost/",
    "https://LOCALHOST./",
    "https://foo.localhost/",
    "https://foo.local/",
    "https://foo.internal/",
    "https://host.tailnet.ts.net/",
    "https://random.trycloudflare.com/",
    "https://foo.nip.io/",
    "https://printer.lan/",
    "https://router.home.arpa/",
    "https://intranet/",
    "https://127.0.0.1/",
    "https://127.1/",
    "https://2130706433/",
    "https://0x7f.1/",
    "https://0x7f000001/",
    "https://0177.0.0.1/",
    "https://[::1]/",
    "https://[::ffff:127.0.0.1]/",
  ]) {
    let dnsCalls = 0;
    const host = new URL(url).hostname;
    const sandbox = {
      dnsResolve: () => {
        dnsCalls += 1;
        return "93.184.216.34";
      },
      isPlainHostName: (/** @type {string} */ value) => !value.includes("."),
      isInNet: () => false,
    };
    const find = /** @type {(url: string, host: string) => string} */ (
      vm.runInNewContext(`${PAC}\nFindProxyForURL`, sandbox)
    );
    assert.equal(find(url, host), DEAD, url);
    assert.equal(dnsCalls, 0, `${url} must not trigger DNS`);
  }
});

test("public names are DIRECT when DNS returns a public IPv4 address", () => {
  assert.equal(proxyFor("https://example.com/", { "example.com": "93.184.216.34" }), DIRECT);
  assert.equal(
    proxyFor("https://other.test/", { "other.test": "1.1.1.1" }),
    DIRECT,
    "the PAC enforces the private rule, not the main-frame allowlist",
  );
});

test("unresolvable names fail closed", () => {
  assert.equal(proxyFor("https://example.com/", {}), DEAD);
  assert.equal(proxyFor("https://example.com/", { "example.com": null }), DEAD);
});

test("IPv4 private ranges are dead via isInNet", () => {
  for (const address of [
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.10",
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
  ]) {
    assert.equal(proxyFor("https://example.com/", { "example.com": address }), DEAD, address);
  }
});

test("IPv6 answers are classified by hand and never passed to isInNet", () => {
  const track = /** @type {{ inNetCalls: string[] }} */ ({ inNetCalls: [] });
  for (const address of [
    "::",
    "::1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "::ffff:10.0.0.1",
    "::ffff:192.168.1.1",
    "::ffff:169.254.169.254",
    "::ffff:127.0.0.1",
    "2001:db8::1",
    "ff02::1",
    "64:ff9b::10.0.0.1",
    "2002:0a00:0001::1",
  ]) {
    assert.equal(
      proxyFor("https://example.com/", { "example.com": address }, track),
      DEAD,
      address,
    );
  }
  assert.deepEqual(track.inNetCalls, [], "isInNet must not be called for IPv6");
});

test("public IPv6 answers are DIRECT", () => {
  for (const address of ["2606:4700:4700::1111", "2001:4860:4860::8888"]) {
    assert.equal(proxyFor("https://example.com/", { "example.com": address }), DIRECT, address);
  }
});

test("PAC source contains no URL-specific allowlist and pacDataUrl uses the right mime", () => {
  assert.doesNotMatch(PAC, /example\\?\.com/);
  const dataUrl = pacDataUrl(PAC);
  assert.ok(dataUrl.startsWith("data:application/x-ns-proxy-autoconfig,"));
  assert.equal(decodeURIComponent(dataUrl.slice(dataUrl.indexOf(",") + 1)), PAC);
});

test("pacDataUrl rejects non-string input", () => {
  // @ts-expect-error runtime hardening
  assert.throws(() => pacDataUrl(42), TypeError);
});

test("the generated PAC is syntactically valid JavaScript", () => {
  assert.doesNotThrow(() => new vm.Script(PAC));
});
