/**
 * Shared palette and drawing helpers for the README diagrams (scripts/gen-readme-svg.mjs).
 *
 * Every shape is written once and painted from a palette, so the dark and light files differ
 * only in colour. The diagrams have no background of their own: they sit on GitHub's page
 * colour, which is why each palette is tuned against #0d1117 (dark) and #ffffff (light).
 */

export const SANS =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', 'DejaVu Sans', sans-serif";
export const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'DejaVu Sans Mono', monospace";

export const DARK = {
  card: "#151b24",
  line: "#ffffff",
  line_op: "0.12",
  hair: "0.08",
  fg: "#e6edf3",
  muted: "#9198a1",
  faint: "#6e7681",
  accent: "#3fd29a",
  accent_line: "rgba(63,210,154,0.55)",
  wire: "#58a6ff",
};

export const LIGHT = {
  card: "#f6f8fa",
  line: "#1f2328",
  line_op: "0.16",
  hair: "0.10",
  fg: "#1f2328",
  muted: "#59636e",
  faint: "#818b98",
  accent: "#0c8a5f",
  accent_line: "rgba(12,138,95,0.55)",
  wire: "#0969da",
};

/** @typedef {typeof DARK} Palette */

/**
 * @param {string} s
 * @returns {string} the text, safe inside an SVG element or attribute
 */
export function esc(s) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * One line of text. `spans` lets a line mix colours: [["NEEDS_HUMAN:", accent], [" rest", fg]].
 * @param {number} x
 * @param {number} y
 * @param {string | Array<[string, string]>} content
 * @param {{ font?: "sans" | "mono", size?: number, weight?: number, fill?: string, anchor?: string }} o
 * @returns {string}
 */
export function text(x, y, content, o = {}) {
  const family = o.font === "mono" ? "mono" : "sans";
  const attrs = [
    `x="${x}"`,
    `y="${y}"`,
    `class="${family}"`,
    `font-size="${o.size ?? 13}"`,
    o.weight ? `font-weight="${o.weight}"` : "",
    o.fill ? `fill="${o.fill}"` : "",
    o.anchor ? `text-anchor="${o.anchor}"` : "",
    `xml:space="preserve"`,
  ]
    .filter(Boolean)
    .join(" ");
  const body =
    typeof content === "string"
      ? esc(content)
      : content.map(([s, fill]) => `<tspan fill="${fill}">${esc(s)}</tspan>`).join("");
  return `<text ${attrs}>${body}</text>`;
}

/**
 * A rounded panel.
 * @param {Palette} p
 * @param {{ x: number, y: number, w: number, h: number, rx?: number, accent?: boolean, dashed?: boolean, fill?: string }} b
 * @returns {string}
 */
export function panel(p, b) {
  const stroke = b.accent
    ? `stroke="${p.accent_line}"`
    : `stroke="${p.line}" stroke-opacity="${b.dashed ? p.line_op : p.line_op}"`;
  const dash = b.dashed ? ` stroke-dasharray="4 5"` : "";
  const fill = b.fill ?? p.card;
  return `<rect x="${b.x + 0.5}" y="${b.y + 0.5}" width="${b.w - 1}" height="${b.h - 1}" rx="${b.rx ?? 12}" fill="${fill}" ${stroke}${dash}/>`;
}

/**
 * An orthogonal connector with an arrowhead drawn as a path (no <marker>, so the head always
 * takes the line colour, also in renderers that ignore marker fill inheritance).
 * @param {string} d path data; the last segment must be horizontal or vertical
 * @param {string} colour
 * @param {{ opacity?: number, dashed?: boolean }} o
 * @returns {string}
 */
export function wire(d, colour, o = {}) {
  const pts = [...d.matchAll(/[MLHV]\s*[-\d.]+(?:[ ,]+[-\d.]+)?/g)].map((m) => m[0]);
  let x = 0;
  let y = 0;
  let px = 0;
  let py = 0;
  for (const seg of pts) {
    const cmd = seg[0];
    const nums = seg.slice(1).trim().split(/[ ,]+/).map(Number);
    px = x;
    py = y;
    if (cmd === "M" || cmd === "L") [x, y] = nums;
    else if (cmd === "H") x = nums[0];
    else if (cmd === "V") y = nums[0];
  }
  const dx = Math.sign(x - px);
  const dy = Math.sign(y - py);
  const s = 6;
  const head = `M${x} ${y} L${x - dx * s - dy * (s * 0.6)} ${y - dy * s - dx * (s * 0.6)} L${x - dx * s + dy * (s * 0.6)} ${y - dy * s + dx * (s * 0.6)} Z`;
  const op = o.opacity ?? 0.85;
  const dash = o.dashed ? ` stroke-dasharray="4 4"` : "";
  return `<path d="${d}" fill="none" stroke="${colour}" stroke-opacity="${op}" stroke-width="1.4" stroke-linejoin="round"${dash}/>
  <path d="${head}" fill="${colour}" fill-opacity="${op}"/>`;
}

/** @returns {string} the <style> block every diagram shares */
export function fonts() {
  return `<style>
    .sans { font-family: ${SANS}; }
    .mono { font-family: ${MONO}; }
  </style>`;
}
