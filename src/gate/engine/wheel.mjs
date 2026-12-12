/**
 * Wheel scrolling for the phone: the wheel turns under the pointer, and a freshly opened page has its
 * pointer at (0, 0) or wherever the last tap left it. Move it under the finger first so the thing the
 * owner is dragging is the thing that scrolls (a feed, a dialog or a nested list, not the corner).
 */

/**
 * @param {{ mouse: import("./types.mjs").RawMouse }} page
 * @param {number} dx
 * @param {number} dy
 * @param {{ x: number, y: number }} [at] pointer position in viewport pixels
 * @returns {Promise<void>}
 */
export async function wheelAt(page, dx, dy, at) {
  if (at) await page.mouse.move(at.x, at.y);
  await page.mouse.wheel(dx, dy);
}

/** The remote viewport (see the engines). */
const VIEWPORT = { width: 430, height: 860 };

/**
 * The pointer position a phone scroll asks for: clamped into the viewport, the centre when missing.
 *
 * @param {Record<string, unknown>} body request body with optional `x` / `y`
 * @returns {{ x: number, y: number }}
 */
export function pointerFrom(body) {
  /** @param {unknown} value @param {number} size @returns {number} */
  const within = (value, size) =>
    typeof value === "number" && Number.isFinite(value)
      ? Math.min(Math.max(Math.round(value), 0), size - 1)
      : Math.floor(size / 2);
  return { x: within(body.x, VIEWPORT.width), y: within(body.y, VIEWPORT.height) };
}
