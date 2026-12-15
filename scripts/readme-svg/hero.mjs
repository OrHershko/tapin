/**
 * The README hero: the three moments of one hand-off, left to right.
 *
 * The strings in the two transcripts are the real ones: the NEEDS_HUMAN text is
 * `NEEDS_HUMAN_TEXT` from src/mcp/tools.mjs, and the status fields are the ones
 * `statusPayload()` in src/gate/state.mjs returns after Done. The phone in the middle is the
 * real phone page (assets/hero-phone.jpg, a downscale of assets/phone-unlocked.png), embedded
 * as a data URL because GitHub renders the SVG as an <img>, where external files never load.
 */
import { fonts, panel, text, wire } from "./kit.mjs";

const W = 1000;
const H = 456;
const COL = 292;
const PHONE = { x: 393, y: 36, w: 214, h: 416 };
const LINE = 19;

/**
 * @param {import("./kit.mjs").Palette} p
 * @param {number} x
 * @param {Array<string | Array<[string, string]>>} lines
 * @returns {string} a transcript panel with its lines
 */
function transcript(p, x, lines) {
  const top = 36;
  const h = 30 + (lines.length - 1) * LINE + 22;
  const rows = lines
    .map((line, i) =>
      line === ""
        ? ""
        : text(x + 18, top + 30 + i * LINE, line, { font: "mono", size: 12, fill: p.fg }),
    )
    .filter(Boolean)
    .join("\n  ");
  return `${panel(p, { x, y: top, w: COL, h })}
  ${rows}`;
}

/**
 * @param {import("./kit.mjs").Palette} p
 * @returns {string} the left column: the call that would have needed a login
 */
function wall(p) {
  return `${text(0, 18, "Your agent reaches a login", { size: 15, weight: 600, fill: p.fg })}
  ${transcript(p, 0, [
    [["tapin_navigate", p.wire]],
    [["  https://github.com/settings", p.muted]],
    "",
    [
      ["NEEDS_HUMAN:", p.accent],
      [" unlock the vault", p.fg],
    ],
    "on your phone and press Done,",
    "then call this tool again",
    [["(state: locked)", p.muted]],
  ])}
  ${text(0, 240, "Not an error, and not a guess: the", { fill: p.muted })}
  ${text(0, 259, "tool stops and names the human step.", { fill: p.muted })}`;
}

/**
 * @param {import("./kit.mjs").Palette} p
 * @returns {string} the right column: the same session, after Done
 */
function carryOn(p) {
  const x = W - COL;
  /** @type {(k: string, v: string, accent?: boolean) => Array<[string, string]>} */
  const kv = (k, v, accent) => [
    [`"${k}": `, p.muted],
    [v, accent ? p.accent : p.fg],
  ];
  return `${text(x, 18, "The agent carries on", { size: 15, weight: 600, fill: p.fg })}
  ${transcript(p, x, [
    [["tapin_status", p.wire]],
    "",
    kv("state", '"unlocked",'),
    kv("agent", '"open",', true),
    kv("loggedIn", "true,", true),
    kv("host", '"github.com"'),
    "",
  ])}
  ${text(x, 240, "Same browser session, signed in.", { fill: p.muted })}
  ${text(x, 259, "The password never reached the model.", { fill: p.muted })}`;
}

/**
 * @param {import("./kit.mjs").Palette} p
 * @param {string} jpegBase64
 * @returns {string} the middle column: the real phone page
 */
function phone(p, jpegBase64) {
  const { x, y, w, h } = PHONE;
  return `${text(x, 18, "You do that one step", { size: 15, weight: 600, fill: p.fg })}
  <clipPath id="screen"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="18"/></clipPath>
  <image href="data:image/jpeg;base64,${jpegBase64}" x="${x}" y="${y}" width="${w}" height="${h}" preserveAspectRatio="xMidYMid slice" clip-path="url(#screen)"/>
  <rect x="${x + 0.5}" y="${y + 0.5}" width="${w - 1}" height="${h - 1}" rx="18" fill="none" stroke="${p.line}" stroke-opacity="${p.line_op}"/>`;
}

/**
 * @param {import("./kit.mjs").Palette} p
 * @returns {string} the two hand-off arrows and their labels
 */
function arrows(p) {
  const y = 104;
  const leftMid = (COL + PHONE.x) / 2;
  const rightMid = (PHONE.x + PHONE.w + W - COL) / 2;
  return `${wire(`M${COL + 10} ${y} H ${PHONE.x - 10}`, p.accent)}
  ${text(leftMid, y - 10, "pair link", { font: "mono", size: 11, fill: p.accent, anchor: "middle" })}
  ${wire(`M${PHONE.x + PHONE.w + 10} ${y} H ${W - COL - 10}`, p.accent)}
  ${text(rightMid, y - 10, "Done", { font: "mono", size: 11, fill: p.accent, anchor: "middle" })}`;
}

/**
 * @param {import("./kit.mjs").Palette} p
 * @param {string} jpegBase64 the phone screenshot
 * @returns {string} SVG source
 */
export function hero(p, jpegBase64) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="One hand-off in three steps. Left: the agent calls tapin_navigate and gets NEEDS_HUMAN: unlock the vault on your phone and press Done, then call this tool again. Middle: the owner's phone shows the streamed page with Done, Manual login and Lock now. Right: after Done, tapin_status answers state unlocked, agent open, loggedIn true, host github.com.">
  <title>tapin: the agent stops at a login, you do the step on your phone, the agent carries on</title>
  <defs>${fonts()}</defs>
  ${wall(p)}
  ${phone(p, jpegBase64)}
  ${arrows(p)}
  ${carryOn(p)}
</svg>
`;
}
