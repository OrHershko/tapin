/**
 * URL/address fixtures shared by the JavaScript guard and PAC tests, so a bypass form
 * added to one enforcement path is automatically exercised against the other.
 */

/** Hostnames that must be refused by the private-host rule. */
export const BLOCKED_NAMES = Object.freeze([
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
]);

/** IP literals in every spelling the WHATWG URL parser accepts. */
export const IP_LITERAL_URLS = Object.freeze([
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
]);

/** Private/reserved IPv4 answers that must fail the resolved-address rule. */
export const PRIVATE_IPV4 = Object.freeze([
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
]);

/** Private/reserved IPv6 answers, including IPv4-mapped forms. */
export const PRIVATE_IPV6 = Object.freeze([
  "::1",
  "::",
  "fc00::1",
  "fd12:3456::1",
  "fe80::1",
  "::ffff:10.0.0.1",
  "::ffff:192.168.1.1",
  "::ffff:169.254.169.254",
  "::ffff:127.0.0.1",
  "::ffff:7f00:1",
  "::ffff:a00:1",
  "::ffff:a9fe:a9fe",
  "2001:db8::1",
  "2001:0:4136:e378:8000:63bf:3fff:fdd2",
  "ff02::1",
]);
