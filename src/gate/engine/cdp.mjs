/**
 * CDP `Fetch` guard for the Chromium engine adapter (PLAN §4/I4).
 *
 * Purpose: own every paused-request decision the Playwright route cannot see — redirect
 * hops — on the page target AND on out-of-process iframe targets. The route guard in
 * `chromium.mjs` stays the first line; this module is the hop layer.
 *
 * Invariants this module protects:
 * - `Fetch` is enabled on the page target and on every out-of-process iframe target
 *   (cross-site iframes are separate CDP targets whose requests the page session cannot
 *   see; `context.newCDPSession(frame)` exposes each one, and throws for same-process
 *   frames, which the page session already covers);
 * - the main frame id is read once at startup; the paused-request handler never awaits
 *   another CDP round-trip — it only awaits the final `Fetch.continueRequest` /
 *   `Fetch.failRequest` for the paused request itself (awaiting another command inside a
 *   paused-request handler deadlocks the first load);
 * - in a child target every `Document` request is an IFRAME DOCUMENT (the child target's
 *   root frame IS the iframe), so it gets the iframe rule, not the main-frame allowlist;
 * - a guard error fails closed (`guard-error`).
 */

import { logBlocked } from "./types.mjs";

/** @typedef {import("./types.mjs").RawCdp} RawCdp */
/** @typedef {import("./types.mjs").RawContext} RawContext */
/** @typedef {import("./types.mjs").RawFrame} RawFrame */
/** @typedef {import("./types.mjs").RawPage} RawPage */
/** @typedef {import("../guard.mjs").GuardDecision} GuardDecision */
/** @typedef {import("./classify.mjs").RequestKind} RequestKind */
/** @typedef {import("../../logger.mjs").Logger} Logger */

/**
 * Decide one intercepted URL. Injected by the adapter so this module stays free of DNS.
 *
 * @typedef {(url: string, kind: RequestKind) => Promise<GuardDecision>} DecideUrl
 */

/**
 * @typedef {object} FetchPausedEvent
 * @property {string} requestId
 * @property {string} resourceType
 * @property {string} [frameId]
 * @property {{ url: string }} request
 * @property {string} [redirectedRequestId]
 */

/**
 * Classify a paused CDP request on the page target: `Document` in the main frame is a
 * main-frame navigation, `Document` in any other frame is an IFRAME DOCUMENT, everything
 * else is a subresource. When the main frame id could not be read, every Document is
 * treated as main (the stricter reading).
 *
 * @param {FetchPausedEvent} event
 * @param {string} mainFrame
 * @returns {RequestKind}
 */
function pausedKind(event, mainFrame) {
  if (event.resourceType !== "Document") return "resource";
  return !mainFrame || event.frameId === mainFrame ? "main" : "frame";
}

/**
 * Classify a paused request in a CHILD target: an out-of-process iframe's target contains
 * no main frame of the page, so every Document request there is an IFRAME DOCUMENT.
 *
 * @param {FetchPausedEvent} event
 * @returns {RequestKind}
 */
function childKind(event) {
  return event.resourceType === "Document" ? "frame" : "resource";
}

/**
 * Answer one paused request. Only the final Fetch command is awaited.
 *
 * @param {RawCdp} cdp
 * @param {FetchPausedEvent} event
 * @param {RequestKind} kind
 * @param {DecideUrl} decide
 * @param {Logger | undefined} logger
 * @returns {Promise<void>}
 */
async function handlePaused(cdp, event, kind, decide, logger) {
  let decision;
  try {
    decision = await decide(event.request.url, kind);
  } catch (error) {
    logger?.debug("cdp guard decision failed", { error: String(error) });
    decision = { allow: false, reason: "guard-error" };
  }
  if (!decision.allow) logBlocked(logger, decision.reason, event.request.url);
  try {
    await cdp.send(
      decision.allow ? "Fetch.continueRequest" : "Fetch.failRequest",
      decision.allow
        ? { requestId: event.requestId }
        : { requestId: event.requestId, errorReason: "BlockedByClient" },
    );
  } catch (error) {
    logger?.debug("cdp request handling failed", { error: String(error) });
  }
}

/** @param {RawCdp} cdp @returns {Promise<unknown>} */
function enableFetch(cdp) {
  return cdp.send("Fetch.enable", {
    patterns: [{ urlPattern: "*", requestStage: "Request" }],
  });
}

/**
 * Install the hop guard on the page target. The main frame id is read ONCE here, before
 * `Fetch.enable`: asking for it inside the paused-request handler deadlocks the first
 * load.
 *
 * @param {RawContext} context
 * @param {RawPage} page
 * @param {DecideUrl} decide
 * @param {Logger | undefined} logger
 * @returns {Promise<RawCdp>}
 */
export async function installCdpGuard(context, page, decide, logger) {
  const cdp = await context.newCDPSession(page);
  let mainFrame = "";
  try {
    const tree = /** @type {{ frameTree: { frame: { id: string } } }} */ (
      await cdp.send("Page.getFrameTree")
    );
    mainFrame = tree.frameTree.frame.id;
  } catch (error) {
    logger?.debug("main frame id unavailable; treating all Document requests as main", {
      error: String(error),
    });
  }
  cdp.on("Fetch.requestPaused", (value) => {
    const event = /** @type {FetchPausedEvent} */ (value);
    handlePaused(cdp, event, pausedKind(event, mainFrame), decide, logger).catch((error) => {
      logger?.debug("fetch guard failed", { error: String(error) });
    });
  });
  await enableFetch(cdp);
  return cdp;
}

/**
 * Install the hop guard on out-of-process iframe targets (F3). Cross-site iframes run as
 * separate CDP targets, so redirect hops inside them are invisible to the page
 * session's `Fetch` domain. Playwright exposes each out-of-process frame's own session
 * through `context.newCDPSession(frame)`; for a same-process frame that call throws and
 * the page session already covers it, so the rejection is skipped. A frame becomes
 * out-of-process when it navigates cross-site, so both `frameattached` and every
 * `framenavigated` retry the attach.
 *
 * @param {RawContext} context
 * @param {RawPage} page
 * @param {DecideUrl} decide
 * @param {Logger | undefined} logger
 * @returns {void}
 */
export function installChildTargetGuard(context, page, decide, logger) {
  /** @type {WeakMap<RawFrame, RawCdp>} Frame -> the child session already guarded. */
  const guarded = new WeakMap();
  /** @param {unknown} value */
  const guardFrame = (value) => {
    const frame = /** @type {RawFrame} */ (value);
    if (frame === page.mainFrame()) return;
    context
      .newCDPSession(frame)
      .then((session) => {
        if (guarded.get(frame) === session) return undefined;
        guarded.set(frame, session);
        session.on("Fetch.requestPaused", (paused) => {
          const event = /** @type {FetchPausedEvent} */ (paused);
          handlePaused(session, event, childKind(event), decide, logger).catch((error) => {
            logger?.debug("child-target fetch guard failed", { error: String(error) });
          });
        });
        return enableFetch(session);
      })
      .catch(() => {
        // Same-process frame (or not yet out-of-process): the page session's Fetch domain
        // already covers it, and the next frameattached/framenavigated retries.
      });
  };
  page.on("frameattached", guardFrame);
  page.on("framenavigated", guardFrame);
}
