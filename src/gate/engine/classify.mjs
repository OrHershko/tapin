/**
 * Request classification for the engine adapters (PLAN §4/I4, §5.3).
 *
 * Purpose: turn the frame signals an engine already reports (Playwright: navigation flag +
 * frame parent; CDP: resourceType + frameId) into one of three kinds — main-frame
 * navigation, IFRAME DOCUMENT, subresource — and map each kind to its guard decision. Moved
 * out of `types.mjs` to keep that module inside the 400-line limit.
 *
 * Invariants this module protects:
 * - an iframe document is recognized only from real engine signals, never invented;
 * - `main` keeps the selected-sites allowlist, `frame` gets the conservative I4 reading
 *   (https to a public host, not restricted to the selected sites), `resource` keeps the
 *   legacy subresource rules (plain http to public hosts, `data:`/`blob:`);
 * - the decision functions are pure: no DNS, no browser, no I/O.
 */

import { evaluateFrameDocument, evaluateNavigation, evaluateRequest } from "../guard.mjs";
import { isTopNavigation } from "./types.mjs";

/** @typedef {import("../guard.mjs").GuardPolicy} GuardPolicy */
/** @typedef {import("../guard.mjs").GuardDecision} GuardDecision */
/** @typedef {import("./types.mjs").RawRequest} RawRequest */

/**
 * @typedef {"main" | "frame" | "resource"} RequestKind
 */

/**
 * True for a document navigation in a non-main frame — an IFRAME DOCUMENT: the engine
 * reports it as a navigation request whose frame has a parent. A detached frame returns false
 * here because `isTopNavigation` already treats it as the main frame.
 *
 * @param {RawRequest} request
 * @returns {boolean}
 */
export function isFrameNavigation(request) {
  try {
    return request.isNavigationRequest() && request.frame().parentFrame() !== null;
  } catch {
    return false;
  }
}

/**
 * Classify one intercepted request using only the signals the engine already reports.
 *
 * @param {RawRequest} request
 * @returns {RequestKind}
 */
export function requestKind(request) {
  if (isTopNavigation(request)) return "main";
  if (isFrameNavigation(request)) return "frame";
  return "resource";
}

/**
 * Synchronous guard decision for one intercepted request (no DNS answers yet).
 *
 * @param {GuardPolicy} policy
 * @param {string} url
 * @param {RequestKind} kind
 * @returns {GuardDecision}
 */
export function decideByKind(policy, url, kind) {
  if (kind === "main") return evaluateNavigation(policy, { url, isMainFrame: true });
  if (kind === "frame") return evaluateFrameDocument(policy, { url });
  return evaluateRequest(policy, { url });
}

/**
 * Same decision, re-evaluated with the DNS answers the caller resolved itself.
 *
 * @param {GuardPolicy} policy
 * @param {string} url
 * @param {RequestKind} kind
 * @param {(string | { address: string })[]} resolvedAddresses
 * @returns {GuardDecision}
 */
export function decideByKindWithAddresses(policy, url, kind, resolvedAddresses) {
  if (kind === "main") {
    return evaluateNavigation(policy, { url, isMainFrame: true, resolvedAddresses });
  }
  if (kind === "frame") return evaluateFrameDocument(policy, { url, resolvedAddresses });
  return evaluateRequest(policy, { url, resolvedAddresses });
}
