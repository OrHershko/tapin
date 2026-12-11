/**
 * IP-address classification for the navigation guard (PLAN §4/I4).
 *
 * Purpose: answer exactly one question — is this literal address globally routable? Moved out
 * of `guard.mjs` so the policy module stays within the 400-line limit; `guard.mjs` re-exports
 * `isPublicAddress` so existing importers are unchanged.
 *
 * Invariants this module protects:
 * - IPv4 and IPv6 are both classified by hand (PAC `isInNet` is IPv4-only and matches IPv6
 *   strings wrongly, so the same rules are implemented here in JavaScript);
 * - private, loopback, link-local, CGNAT, ULA, multicast, documentation, benchmarking,
 *   reserved, Teredo (2001::/32) and IPv4-embedded (mapped/NAT64/6to4) forms with a private
 *   embedded address are never public;
 * - anything that does not parse as an IP literal is not public (fail closed).
 */

import { isIP } from "node:net";

/**
 * @param {string} text
 * @returns {number[] | null}
 */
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

/**
 * @param {string} side
 * @returns {number[] | null}
 */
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

/**
 * @param {string} address
 * @returns {Uint8Array | null}
 */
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

/**
 * @param {number} a
 * @param {number} b
 * @param {number} c
 * @param {number} d
 * @returns {number}
 */
function ipv4Int(a, b, c, d) {
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

/**
 * @param {string} cidr
 * @returns {readonly [number, number]}
 */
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

/**
 * @param {number} value
 * @param {number} base
 * @param {number} bits
 * @returns {boolean}
 */
function inIpv4Prefix(value, base, bits) {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (value & mask) === (base & mask);
}

/**
 * @param {number} a
 * @param {number} b
 * @param {number} c
 * @param {number} d
 * @returns {boolean}
 */
function isPublicIpv4(a, b, c, d) {
  const value = ipv4Int(a, b, c, d);
  return !PRIVATE_IPV4.some(([base, bits]) => inIpv4Prefix(value, base, bits));
}

/**
 * @param {Uint8Array} bytes
 * @param {ArrayLike<number>} prefix
 * @param {number} bits
 * @returns {boolean}
 */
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

/**
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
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

/**
 * @param {string} address
 * @returns {boolean} True only for globally routable addresses.
 */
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
