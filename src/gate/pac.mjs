/**
 * PAC-file builder for the Firefox/Camoufox engine.
 *
 * Purpose: stop private destinations before Firefox opens a socket, including every
 * redirect hop, which Playwright's route handler does not see.
 *
 * Invariants this module protects (PLAN §4/I4):
 * - private, loopback, link-local, CGNAT, ULA, IPv6 and tunnel targets go to the dead
 *   proxy `127.0.0.1:9`; everything else is DIRECT;
 * - IPv6 answers are classified by hand because `isInNet` is IPv4-only and returns
 *   wrong matches for IPv6 strings;
 * - an unresolvable name is blocked (fail closed).
 *
 * The generated script uses only PAC built-ins so Firefox can evaluate it in its own
 * sandbox. It cannot enforce the main-frame allowlist (PAC has no frame context); the
 * Playwright route installed by the engine does that.
 */

import { BLOCKED_HOST_SUFFIXES } from "./guard.mjs";

/** MIME type Firefox expects for an autoconfig data URL. */
const PAC_MIME = "application/x-ns-proxy-autoconfig";

/**
 * PAC body. `__SUFFIXES__` is replaced with the shared host-suffix list so Firefox
 * and the JavaScript guard can never drift apart.
 */
const PAC_TEMPLATE = `function FindProxyForURL(url, host) {
  var DEAD = "PROXY 127.0.0.1:9";
  var DIRECT = "DIRECT";
  var SUFFIXES = __SUFFIXES__;
  var h = String(host || "").toLowerCase().replace(/\\.+$/, "");
  if (!h) return DEAD;
  for (var i = 0; i < SUFFIXES.length; i++) {
    var suffix = SUFFIXES[i];
    if (h === suffix || h.slice(-(suffix.length + 1)) === "." + suffix) return DEAD;
  }
  if (h.charAt(0) === "[" || h.indexOf(":") >= 0) return DEAD;
  if (isNumericIpv4(h)) return DEAD;
  if (isPlainHostName(h)) return DEAD;
  var ip = dnsResolve(h);
  if (!ip) return DEAD;
  ip = String(ip).toLowerCase();
  if (ip.charAt(0) === "[" && ip.charAt(ip.length - 1) === "]") {
    ip = ip.slice(1, ip.length - 1);
  }
  if (ip.indexOf(":") >= 0) {
    // isInNet() is IPv4-only and matches IPv6 strings wrongly, so classify by hand.
    if (ip === "::" || ip === "::1" || ip.indexOf("::") === 0) return DEAD;
    if (/^f[cd]/.test(ip)) return DEAD;
    if (/^fe[89ab]/.test(ip)) return DEAD;
    if (/^fe[c-f]/.test(ip)) return DEAD;
    if (/^ff/.test(ip)) return DEAD;
    if (/^2001:db8:/.test(ip)) return DEAD;
    // NAT64, 6to4 and Teredo embed an IPv4 address; fail closed. Teredo is 2001::/32,
    // so accept the compressed and the full four-zero spelling of the second hextet.
    if (/^64:ff9b:/.test(ip) || /^2002:/.test(ip) || /^2001:(?:0{1,4})?:/.test(ip)) return DEAD;
    return DIRECT;
  }
  if (!/^\\d{1,3}(?:\\.\\d{1,3}){3}$/.test(ip)) return DEAD;
  if (isInNet(ip, "0.0.0.0", "255.0.0.0")) return DEAD;
  if (isInNet(ip, "10.0.0.0", "255.0.0.0")) return DEAD;
  if (isInNet(ip, "100.64.0.0", "255.192.0.0")) return DEAD;
  if (isInNet(ip, "127.0.0.0", "255.0.0.0")) return DEAD;
  if (isInNet(ip, "169.254.0.0", "255.255.0.0")) return DEAD;
  if (isInNet(ip, "172.16.0.0", "255.240.0.0")) return DEAD;
  if (isInNet(ip, "192.0.0.0", "255.255.255.0")) return DEAD;
  if (isInNet(ip, "192.0.2.0", "255.255.255.0")) return DEAD;
  if (isInNet(ip, "192.168.0.0", "255.255.0.0")) return DEAD;
  if (isInNet(ip, "198.18.0.0", "255.254.0.0")) return DEAD;
  if (isInNet(ip, "198.51.100.0", "255.255.255.0")) return DEAD;
  if (isInNet(ip, "203.0.113.0", "255.255.255.0")) return DEAD;
  if (isInNet(ip, "224.0.0.0", "255.0.0.0")) return DEAD;
  if (isInNet(ip, "240.0.0.0", "240.0.0.0")) return DEAD;
  return DIRECT;
}

function isNumericIpv4(host) {
  var parts = host.split(".");
  if (parts.length < 2 || parts.length > 4) return false;
  for (var i = 0; i < parts.length; i++) {
    if (!/^(?:0x[0-9a-f]+|[0-9]+)$/.test(parts[i])) return false;
  }
  return true;
}`;

/**
 * @param {import("./guard.mjs").GuardPolicy} policy
 * @returns {string} PAC source, safe to place in a data URL.
 */
export function buildPac(policy) {
  const selected = policy?.hostRegexes?.length ?? 0;
  const header =
    `// tapin navigation guard: ${selected} selected site host pattern(s)\n` +
    "// Private and unresolvable targets are sent to a dead proxy; every other target is DIRECT.\n";
  return header + PAC_TEMPLATE.replace("__SUFFIXES__", JSON.stringify(BLOCKED_HOST_SUFFIXES));
}

/**
 * Wrap PAC source in the exact data URL mime Firefox requires (PLAN §4/I4).
 *
 * @param {string} pac
 * @returns {string}
 * @throws {TypeError} When `pac` is not a string.
 */
export function pacDataUrl(pac) {
  if (typeof pac !== "string") throw new TypeError("PAC source must be a string");
  return `data:${PAC_MIME},${encodeURIComponent(pac)}`;
}
