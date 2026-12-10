/**
 * Optional page-level helpers on top of the engine `Session` (PLAN §5.3, §5.5).
 *
 * Purpose: the Session contract exposes navigation, input, screenshots, storage state and
 * cookies, but not two things the legacy gate used: coordinate taps and in-page evaluation
 * (probe, localStorage, request replay). Both real adapters expose the Playwright page as
 * the optional `session.page` handle, so these helpers use it without teaching the gate a
 * concrete engine name.
 *
 * Invariants this module protects:
 * - no helper returns a value observed by an engine-specific API that is not page-local:
 *   in-page fetches use the page's own cookies/origin (`credentials: "include"`);
 * - `probe` returns geometry and a `filled` boolean only, never a field value;
 * - a missing page handle fails closed with a normal error (mapped to 500 `engine`).
 */

/**
 * @typedef {object} BrowserElement
 * @property {string} tagName
 * @property {string} [type]
 * @property {string} [placeholder]
 * @property {string} [value]
 * @property {unknown} [offsetParent]
 * @property {string} [innerText]
 * @property {() => { x: number, y: number, width: number, height: number }} getBoundingClientRect
 * @property {(name: string) => string | null} getAttribute
 */

/**
 * @typedef {object} BrowserStorage
 * @property {number} length
 * @property {(index: number) => string | null} key
 * @property {(key: string) => string | null} getItem
 */

/**
 * @typedef {object} BrowserScope
 * @property {BrowserStorage} localStorage
 * @property {BrowserStorage} sessionStorage
 * @property {{ origin: string }} location
 * @property {{ activeElement: BrowserElement | null, querySelectorAll: (selector: string) => ArrayLike<BrowserElement> }} document
 * @property {(url: string, init: Record<string, unknown>) => Promise<PageResponse>} fetch
 */

/**
 * @typedef {object} PageResponse
 * @property {number} status
 * @property {{ forEach: (callback: (value: string, key: string) => void) => void }} headers
 * @property {() => Promise<string>} text
 */

/**
 * @typedef {object} PageHandle
 * @property {(callback: (...args: never[]) => unknown, argument?: unknown) => Promise<unknown>} evaluate
 * @property {(() => Promise<string>)} [title]
 * @property {{ click?: (x: number, y: number) => Promise<void> }} [mouse]
 */

/**
 * @param {import("./engine/types.mjs").Session} session
 * @returns {PageHandle}
 * @throws {Error} When the engine did not expose a page handle.
 */
export function pageHandle(session) {
  const page = /** @type {{ page?: PageHandle }} */ (session).page;
  if (!page || typeof page.evaluate !== "function") {
    throw new Error("engine session does not expose a page handle");
  }
  return page;
}

/**
 * @param {import("./engine/types.mjs").Session} session
 * @returns {Promise<string>} Page title, capped at 40 chars; "" when unavailable.
 */
export async function pageTitle(session) {
  const page = /** @type {{ page?: PageHandle }} */ (session).page;
  if (!page || typeof page.title !== "function") return "";
  try {
    return String(await page.title()).slice(0, 40);
  } catch {
    return ""; // the page may be navigating or closed; status must still answer
  }
}

/**
 * Tap absolute viewport coordinates (legacy phone tap).
 *
 * @param {import("./engine/types.mjs").Session} session
 * @param {number} x
 * @param {number} y
 * @returns {Promise<void>}
 */
export async function tapAt(session, x, y) {
  const page = pageHandle(session);
  const click = page.mouse?.click;
  if (typeof click !== "function") throw new Error("engine session cannot tap coordinates");
  await click.call(page.mouse, x, y);
}

/**
 * Geometry and focus metadata only (legacy probe): no field values.
 *
 * @param {import("./engine/types.mjs").Session} session
 * @returns {Promise<Record<string, unknown>>}
 */
export async function probeInPage(session) {
  const page = pageHandle(session);
  const result = await page.evaluate(() => {
    const scope = /** @type {BrowserScope} */ (/** @type {unknown} */ (globalThis));
    const element = scope.document.activeElement;
    /** @param {BrowserElement} node @returns {number[]} */
    const rect = (node) => {
      const box = node.getBoundingClientRect();
      return [Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)];
    };
    /** @param {BrowserElement} node @param {number} limit @returns {string} */
    const text = (node, limit) =>
      (node.placeholder || node.getAttribute("aria-label") || node.innerText || "").slice(0, limit);
    const active = element
      ? {
          tag: element.tagName,
          type: element.type || "",
          ph: text(element, 40),
          filled: !!(element.value && element.value.length),
        }
      : null;
    const nodes = /** @type {BrowserElement[]} */ (
      Array.from(scope.document.querySelectorAll("input,button"))
    );
    const inputs = nodes
      .filter((node) => node.offsetParent)
      .slice(0, 12)
      .map((node) => ({
        tag: node.tagName,
        type: node.type || "",
        ph: text(node, 30),
        rect: rect(node),
      }));
    return { active, inputs };
  });
  return /** @type {Record<string, unknown>} */ (result);
}

/**
 * Current page localStorage/sessionStorage values (unsafeCredentialAccess only, scoped by
 * the caller before this function is reached).
 *
 * @param {import("./engine/types.mjs").Session} session
 * @returns {Promise<{ origin: string, local: Record<string, string>, session: Record<string, string> }>}
 */
export async function storageInPage(session) {
  const page = pageHandle(session);
  const result = await page.evaluate(() => {
    const scope = /** @type {BrowserScope} */ (/** @type {unknown} */ (globalThis));
    /** @param {BrowserStorage} storage @returns {Record<string, string>} */
    const dump = (storage) => {
      /** @type {Record<string, string>} */
      const out = {};
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (key !== null) out[key] = storage.getItem(key) ?? "";
      }
      return out;
    };
    return {
      origin: scope.location.origin,
      // eslint-disable-next-line n/no-unsupported-features/node-builtins -- in-page browser globals, not Node builtins
      local: dump(scope.localStorage),
      // eslint-disable-next-line n/no-unsupported-features/node-builtins -- in-page browser globals, not Node builtins
      session: dump(scope.sessionStorage),
    };
  });
  return /** @type {{ origin: string, local: Record<string, string>, session: Record<string, string> }} */ (
    result
  );
}

/**
 * Replay one request from inside the page (legacy `fetch`): the page's cookies, origin and
 * CORS rules apply. The response body is capped at 20 KB.
 *
 * @param {import("./engine/types.mjs").Session} session
 * @param {{ url: string, method: string, headers: Record<string, string>, body: string | undefined }} request
 * @returns {Promise<Record<string, unknown>>}
 */
export async function replayInPage(session, request) {
  const page = pageHandle(session);
  const result = await page.evaluate(async (argument) => {
    const scope = /** @type {BrowserScope} */ (/** @type {unknown} */ (globalThis));
    const input =
      /** @type {{ url: string, method: string, headers: Record<string, string>, body: string | undefined }} */ (
        argument
      );
    try {
      const response = await scope.fetch(input.url, {
        method: input.method,
        headers: input.headers,
        body: input.body,
        credentials: "include",
      });
      const headers = /** @type {Record<string, string>} */ ({});
      response.headers.forEach((value, key) => {
        headers[key] = value;
      });
      const text = await response.text();
      return { status: response.status, headers, body: text.slice(0, 20000) };
    } catch (error) {
      return { error: String(error) };
    }
  }, request);
  return /** @type {Record<string, unknown>} */ (result);
}
