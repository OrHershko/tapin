/**
 * Engine-independent navigation guard.
 *
 * Invariants this module protects (PLAN §4/I4): document navigations — main frame AND
 * iframe documents — are HTTPS only; no userinfo; no IP literal in any spelling; no
 * loopback/LAN/link-local/CGNAT/ULA/tunnel host; resolved answers must be public. The main
 * frame is limited to the selected sites and their SSO hosts; iframe documents only to the
 * public-host rule (not to the selected sites — SSO widgets live elsewhere). Subresources
 * keep the weaker legacy rule (plain HTTP to public hosts, `data:`/`blob:`). Everything here
 * is pure: no DNS, no browser, no I/O. Callers may pass the addresses they resolved
 * themselves through `resolvedAddresses`.
 */
import { isIP } from "node:net";

import { isPublicAddress } from "./ip.mjs";

export { isPublicAddress };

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
 * @typedef {object} FrameDocumentInput
 * @property {string} url Absolute URL of an iframe document navigation.
 * @property {(string | { address: string })[]} [resolvedAddresses] Optional DNS answers.
 */

/**
 * @typedef {object} RequestInput
 * @property {string} url Absolute URL proposed for the subresource request.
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

/** @param {string} url @returns {URL | null} */
function parseUrl(url) {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/**
 * Decide a network (http/https) URL after parsing: userinfo, host rule and DNS answers.
 *
 * @param {GuardPolicy} policy
 * @param {URL} parsed
 * @param {GuardInput | FrameDocumentInput | RequestInput} input
 * @param {boolean} isMainFrame
 * @param {readonly string[]} protocols Allowed protocols ("https:" only, or both).
 * @returns {GuardDecision}
 */
function decideNetwork(policy, parsed, input, isMainFrame, protocols) {
  if (!protocols.includes(parsed.protocol)) return { allow: false, reason: "protocol" };
  if (parsed.username || parsed.password) return { allow: false, reason: "userinfo" };
  const hostReason = checkHost(policy, normaliseHost(parsed.hostname), isMainFrame);
  if (hostReason !== "ok") return { allow: false, reason: hostReason };
  const addressReason = checkAddresses({
    url: input.url,
    isMainFrame,
    resolvedAddresses: input.resolvedAddresses,
  });
  if (addressReason !== "ok") return { allow: false, reason: addressReason };
  return { allow: true, reason: "ok" };
}

/**
 * Evaluate a main-frame navigation (PLAN §4/I4): HTTPS only, and the host must be one of the
 * selected sites' hosts or their SSO hosts.
 *
 * @param {GuardPolicy} policy
 * @param {GuardInput} input
 * @returns {GuardDecision}
 */
export function evaluateNavigation(policy, input) {
  const parsed = parseUrl(input.url);
  if (!parsed) return { allow: false, reason: "invalid-url" };
  return decideNetwork(policy, parsed, input, input.isMainFrame === true, ["https:"]);
}

/**
 * Evaluate an IFRAME DOCUMENT navigation (PLAN §4/I4): a document navigation in a non-main
 * frame, which the engine reports as a navigation request in a child frame (Playwright) or a
 * `Document` resource with a non-main frameId (CDP). Conservative reading of I4: such a
 * document must be `https:` to a public host — `http:` is denied even to public hosts. The
 * iframe host is NOT restricted to the selected sites (SSO widgets legitimately live
 * elsewhere); the public-host rule is what PLAN promises for iframes. Local, non-network
 * documents stay allowed exactly as the subresource rule already distinguishes them:
 * `about:blank` (same-origin blank document; other `about:` URLs are denied), `data:` (no
 * network destination) and `blob:` only when the origin embedded in the URL itself is an
 * https public host — a blob: URL is same-origin with its creator by construction, so the
 * embedded origin is checked here instead of inventing a new engine signal.
 *
 * @param {GuardPolicy} policy
 * @param {FrameDocumentInput} input
 * @returns {GuardDecision}
 */
export function evaluateFrameDocument(policy, input) {
  const parsed = parseUrl(input.url);
  if (!parsed) return { allow: false, reason: "invalid-url" };
  if (parsed.protocol === "about:") {
    return parsed.href === "about:blank"
      ? { allow: true, reason: "ok" }
      : { allow: false, reason: "protocol" };
  }
  if (parsed.protocol === "data:") return { allow: true, reason: "ok" };
  if (parsed.protocol === "blob:") {
    let inner;
    try {
      inner = new URL(parsed.pathname);
    } catch {
      return { allow: false, reason: "invalid-url" };
    }
    if (inner.protocol !== "https:" || inner.username || inner.password) {
      return { allow: false, reason: "protocol" };
    }
    const hostReason = checkHost(policy, normaliseHost(inner.hostname), false);
    if (hostReason !== "ok") return { allow: false, reason: hostReason };
    return { allow: true, reason: "ok" };
  }
  return decideNetwork(policy, parsed, input, false, ["https:"]);
}

/**
 * Evaluate a subresource request. Subresources may use plain HTTP, like the legacy
 * guard, but never userinfo, private hosts, IP literals or private DNS answers.
 * `data:` and `blob:` carry no network destination and are allowed.
 *
 * @param {GuardPolicy} policy
 * @param {RequestInput} input
 * @returns {GuardDecision}
 */
export function evaluateRequest(policy, input) {
  const parsed = parseUrl(input.url);
  if (!parsed) return { allow: false, reason: "invalid-url" };
  if (parsed.protocol === "data:" || parsed.protocol === "blob:") {
    return { allow: true, reason: "ok" };
  }
  if (parsed.protocol === "about:") {
    return parsed.href === "about:blank"
      ? { allow: true, reason: "ok" }
      : { allow: false, reason: "protocol" };
  }
  return decideNetwork(policy, parsed, input, false, ["https:", "http:"]);
}
