/**
 * Engine-independent navigation guard.
 *
 * Invariants this module protects (PLAN §4/I4): navigations are HTTPS only; no userinfo;
 * no IP literal in any spelling; no loopback/LAN/link-local/CGNAT/ULA/tunnel host;
 * resolved answers must be public; the main frame is limited to the selected sites and
 * their SSO hosts, iframes only to the private-host rule. Everything here is pure: no DNS,
 * no browser, no I/O. Callers may pass the addresses they resolved themselves through
 * `resolvedAddresses`.
 */
import { isIP } from "node:net";

/**
 * @typedef {object} GuardPolicy
 * @property {RegExp[]} hostRegexes Host patterns of the selected sites (main frame).
 * @property {(RegExp | string)[]} ssoHosts Identity-provider hosts allowed in the main frame.
 * @property {RegExp[]} allowedFamily Site-family patterns kept for cookie/storage scoping.
 */

/**
 * @typedef {object} GuardInput
 * @property {string} url Absolute URL proposed for the request.
 * @property {boolean} isMainFrame True for a top-level document navigation.
 * @property {(string | { address: string })[]} [resolvedAddresses] Optional DNS answers.
 */

/**
 * @typedef {object} GuardDecision
 * @property {boolean} allow
 * @property {string} reason Stable machine-readable reason (`ok` when allowed).
 */

/**
 * Suffixes that are private, local-only or tunnel endpoints (PLAN §4/I4).
 * Exported so the PAC builder enforces exactly the same list.
 */
export const BLOCKED_HOST_SUFFIXES = Object.freeze([
  "localhost",
  "local",
  "internal",
  "ts.net",
  "trycloudflare.com",
  "lan",
  "home.arpa",
  "nip.io",
  "sslip.io",
  "xip.io",
  "localtest.me",
  "lvh.me",
]);

/** @param {unknown} value @returns {value is RegExp} */
function isRegExp(value) {
  return value instanceof RegExp;
}

/** @param {RegExp | string} value @returns {RegExp} */
function toRegExp(value) {
  if (isRegExp(value)) return value;
  if (typeof value === "string") return new RegExp(value);
  throw new TypeError("host pattern must be a RegExp or a string");
}

/** @param {GuardPolicy} policy @param {string} host @returns {boolean} */
function matchesHostRegex(policy, host) {
  return policy.hostRegexes.some((regex) => {
    regex.lastIndex = 0;
    return regex.test(host);
  });
}

/** @param {GuardPolicy} policy @param {string} host @returns {boolean} */
function matchesSsoHost(policy, host) {
  return policy.ssoHosts.some((entry) => {
    if (isRegExp(entry)) {
      entry.lastIndex = 0;
      return entry.test(host);
    }
    return host === entry || host.endsWith(`.${entry}`);
  });
}

/** @param {string} hostname @returns {string} */
function normaliseHost(hostname) {
  // Strip exactly one trailing dot: `github.com.` is the same DNS name, `github.com..` is not.
  const lower = String(hostname).toLowerCase();
  return lower.endsWith(".") ? lower.slice(0, -1) : lower;
}

/** @param {string} host @returns {boolean} */
function isIpLiteral(host) {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, host.length - 1) : host;
  return isIP(bare) !== 0;
}

/** @param {string} host @returns {boolean} */
function isBlockedHostName(host) {
  return BLOCKED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/** @param {string} text @returns {number[] | null} */
function parseIpv4(text) {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  /** @type {number[]} */
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

/** @param {string} side @returns {number[] | null} */
function parseIpv6Side(side) {
  if (side === "") return [];
  const tokens = side.split(":");
  /** @type {number[]} */
  const words = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.includes(".")) {
      if (index !== tokens.length - 1) return null;
      const octets = parseIpv4(token);
      if (!octets) return null;
      words.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
    words.push(Number.parseInt(token, 16));
  }
  return words;
}

/** @param {string} address @returns {Uint8Array | null} */
function parseIpv6(address) {
  let text = address.toLowerCase();
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, text.length - 1);
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const left = parseIpv6Side(halves[0]);
  const right = halves.length === 2 ? parseIpv6Side(halves[1]) : [];
  if (!left || !right) return null;
  let words;
  if (halves.length === 1) {
    if (left.length !== 8) return null;
    words = left;
  } else {
    const zeros = 8 - left.length - right.length;
    if (zeros < 1) return null;
    words = [...left, ...new Array(zeros).fill(0), ...right];
  }
  const bytes = new Uint8Array(16);
  for (let index = 0; index < words.length; index += 1) {
    bytes[index * 2] = words[index] >> 8;
    bytes[index * 2 + 1] = words[index] & 0xff;
  }
  return bytes;
}

/** @param {number} a @param {number} b @param {number} c @param {number} d @returns {number} */
function ipv4Int(a, b, c, d) {
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

/** @param {string} cidr @returns {readonly [number, number]} */
function parseIpv4Cidr(cidr) {
  const [address, bits] = cidr.split("/");
  const octets = parseIpv4(address);
  if (!octets) throw new TypeError(`bad IPv4 CIDR: ${cidr}`);
  return [ipv4Int(octets[0], octets[1], octets[2], octets[3]), Number(bits)];
}

/**
 * IPv4 ranges that are never public: unspecified, RFC1918, CGNAT, loopback,
 * link-local, documentation, benchmarking, multicast and reserved space.
 */
const PRIVATE_IPV4 = Object.freeze(
  [
    "0.0.0.0/8",
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.0.0.0/24",
    "192.0.2.0/24",
    "192.168.0.0/16",
    "198.18.0.0/15",
    "198.51.100.0/24",
    "203.0.113.0/24",
    "224.0.0.0/4",
    "240.0.0.0/4",
  ].map(parseIpv4Cidr),
);

/** IPv6 ranges that are never public: unspecified, loopback, ULA, link/site-local, Teredo
 * (2001::/32, also blocked by the PAC), multicast and docs. */
const PRIVATE_IPV6 = Object.freeze(
  [
    "::/128",
    "::1/128",
    "fc00::/7",
    "fe80::/10",
    "fec0::/10",
    "ff00::/8",
    "2001::/32",
    "2001:db8::/32",
  ].map((cidr) => {
    const [address, bits] = cidr.split("/");
    const bytes = parseIpv6(address);
    if (!bytes) throw new TypeError(`bad IPv6 CIDR: ${cidr}`);
    return { bytes, bits: Number(bits) };
  }),
);

/** IPv6 forms that embed an IPv4 address: compatible/mapped, NAT64 and 6to4. */
const EMBEDDED_IPV4 = Object.freeze([
  { bytes: /** @type {Uint8Array} */ (parseIpv6("::")), bits: 96, offset: 12 },
  { bytes: /** @type {Uint8Array} */ (parseIpv6("::ffff:0:0")), bits: 96, offset: 12 },
  { bytes: /** @type {Uint8Array} */ (parseIpv6("64:ff9b::")), bits: 96, offset: 12 },
  { bytes: /** @type {Uint8Array} */ (parseIpv6("2002::")), bits: 16, offset: 2 },
]);

/** @param {number} value @param {number} base @param {number} bits @returns {boolean} */
function inIpv4Prefix(value, base, bits) {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (value & mask) === (base & mask);
}

/** @param {number} a @param {number} b @param {number} c @param {number} d @returns {boolean} */
function isPublicIpv4(a, b, c, d) {
  const value = ipv4Int(a, b, c, d);
  return !PRIVATE_IPV4.some(([base, bits]) => inIpv4Prefix(value, base, bits));
}

/** @param {Uint8Array} bytes @param {ArrayLike<number>} prefix @param {number} bits @returns {boolean} */
function matchesIpv6Prefix(bytes, prefix, bits) {
  let remaining = bits;
  for (let index = 0; index < prefix.length && remaining > 0; index += 1) {
    const take = Math.min(8, remaining);
    const mask = (0xff << (8 - take)) & 0xff;
    if ((bytes[index] & mask) !== (prefix[index] & mask)) return false;
    remaining -= take;
  }
  return true;
}

/** @param {Uint8Array} bytes @returns {boolean} */
function isPublicIpv6(bytes) {
  const privatePrefix = PRIVATE_IPV6.some((prefix) =>
    matchesIpv6Prefix(bytes, prefix.bytes, prefix.bits),
  );
  if (privatePrefix) return false;
  const embedded = EMBEDDED_IPV4.find((prefix) =>
    matchesIpv6Prefix(bytes, prefix.bytes, prefix.bits),
  );
  if (!embedded) return true;
  const offset = embedded.offset;
  return isPublicIpv4(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

/** @param {string} address @returns {boolean} True only for globally routable addresses. */
export function isPublicAddress(address) {
  const text = String(address).trim();
  const family = isIP(text);
  if (family === 4) {
    const octets = parseIpv4(text);
    return octets ? isPublicIpv4(octets[0], octets[1], octets[2], octets[3]) : false;
  }
  if (family === 6) {
    const bytes = parseIpv6(text);
    return bytes ? isPublicIpv6(bytes) : false;
  }
  return false;
}

/** @param {(string | { address: string })[]} entries @returns {string[]} */
function addressStrings(entries) {
  return entries.map((entry) => {
    if (typeof entry === "string") return entry;
    if (entry && typeof entry.address === "string") return entry.address;
    return "";
  });
}

/** @param {GuardInput} input @returns {string} */
function checkAddresses(input) {
  if (input.resolvedAddresses === undefined) return "ok";
  if (!Array.isArray(input.resolvedAddresses) || input.resolvedAddresses.length === 0) {
    return "address-private";
  }
  const addresses = addressStrings(input.resolvedAddresses);
  return addresses.every((address) => address !== "" && isPublicAddress(address))
    ? "ok"
    : "address-private";
}

/** @param {GuardPolicy} policy @param {string} host @param {boolean} isMainFrame @returns {string} */
function checkHost(policy, host, isMainFrame) {
  if (!host) return "host-missing";
  // normaliseHost already removed one trailing dot; a remaining one means two were present.
  if (host.endsWith(".")) return "host-invalid";
  if (isIpLiteral(host)) return "host-ip-literal";
  if (isBlockedHostName(host)) return "host-blocked-suffix";
  if (!host.includes(".")) return "host-single-label";
  if (isMainFrame) {
    return matchesHostRegex(policy, host) || matchesSsoHost(policy, host)
      ? "ok"
      : "host-not-allowed";
  }
  return "ok";
}

/**
 * Create an immutable guard policy. Inputs are compiled once, before any browser exists.
 *
 * @param {object} [input]
 * @param {(RegExp | string)[]} [input.hostRegexes]
 * @param {(RegExp | string)[]} [input.ssoHosts]
 * @param {(RegExp | string)[]} [input.allowedFamily]
 * @returns {GuardPolicy}
 * @throws {TypeError} When a pattern is neither a RegExp nor a string.
 */
export function createGuardPolicy(input = {}) {
  const hostRegexes = (input.hostRegexes ?? []).map(toRegExp);
  const ssoHosts = (input.ssoHosts ?? []).map((entry) =>
    isRegExp(entry) ? entry : normaliseHost(entry),
  );
  const allowedFamily = (input.allowedFamily ?? []).map(toRegExp);
  return Object.freeze({ hostRegexes, ssoHosts, allowedFamily });
}

/**
 * Evaluate a main-frame or iframe navigation (PLAN §4/I4).
 *
 * @param {GuardPolicy} policy
 * @param {GuardInput} input
 * @returns {GuardDecision}
 */
export function evaluateNavigation(policy, input) {
  let parsed;
  try {
    parsed = new URL(input.url);
  } catch {
    return { allow: false, reason: "invalid-url" };
  }
  if (parsed.protocol !== "https:") return { allow: false, reason: "protocol" };
  if (parsed.username || parsed.password) return { allow: false, reason: "userinfo" };
  const host = normaliseHost(parsed.hostname);
  const hostReason = checkHost(policy, host, input.isMainFrame === true);
  if (hostReason !== "ok") return { allow: false, reason: hostReason };
  const addressReason = checkAddresses(input);
  if (addressReason !== "ok") return { allow: false, reason: addressReason };
  return { allow: true, reason: "ok" };
}

/**
 * Evaluate a subresource request. Subresources may use plain HTTP, like the legacy
 * guard, but never userinfo, private hosts, IP literals or private DNS answers.
 * `data:` and `blob:` carry no network destination and are allowed.
 *
 * @param {GuardPolicy} policy
 * @param {{ url: string, resolvedAddresses?: (string | { address: string })[] }} input
 * @returns {GuardDecision}
 */
export function evaluateRequest(policy, input) {
  let parsed;
  try {
    parsed = new URL(input.url);
  } catch {
    return { allow: false, reason: "invalid-url" };
  }
  if (parsed.protocol === "data:" || parsed.protocol === "blob:") {
    return { allow: true, reason: "ok" };
  }
  if (parsed.protocol === "about:") {
    return parsed.href === "about:blank"
      ? { allow: true, reason: "ok" }
      : { allow: false, reason: "protocol" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { allow: false, reason: "protocol" };
  }
  if (parsed.username || parsed.password) return { allow: false, reason: "userinfo" };
  const host = normaliseHost(parsed.hostname);
  const hostReason = checkHost(policy, host, false);
  if (hostReason !== "ok") return { allow: false, reason: hostReason };
  const addressReason = checkAddresses({
    url: input.url,
    isMainFrame: false,
    resolvedAddresses: input.resolvedAddresses,
  });
  if (addressReason !== "ok") return { allow: false, reason: addressReason };
  return { allow: true, reason: "ok" };
}
