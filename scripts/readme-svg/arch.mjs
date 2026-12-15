/**
 * The README architecture diagram (docs/architecture.md is the source of truth for every arrow).
 *
 * Grid: the two callers on the left, the machine boundary in the middle (supervisor bar, then
 * the gate row and the UI row), the sites the browser reaches on the right. Blue is the agent's
 * path, green the owner's, grey is internal. Every connector is horizontal or vertical and runs
 * in a gutter, so none crosses a box.
 */
import { fonts, panel, text, wire } from "./kit.mjs";

const W = 1000;
const H = 372;
const ROW_A = 120;
const ROW_B = 264;
const BOX_H = 78;
const LEFT = { x: 0, w: 152 };
const C1 = { x: 222, w: 250 };
const C2 = { x: 530, w: 250 };
const RIGHT = { x: 848, w: 152 };

/**
 * @param {import("./kit.mjs").Palette} p
 * @param {{ x: number, y: number, w: number, title: string, tag?: string, lines: string[] }} b
 * @returns {string}
 */
function box(p, b) {
  const tag = b.tag
    ? text(b.x + b.w - 16, b.y + 29, b.tag, {
        font: "mono",
        size: 11.5,
        fill: p.faint,
        anchor: "end",
      })
    : "";
  const lines = b.lines
    .map((l, i) =>
      text(b.x + 16, b.y + 51 + i * 16, l, { font: "mono", size: 11.5, fill: p.muted }),
    )
    .join("\n  ");
  return `${panel(p, { x: b.x, y: b.y, w: b.w, h: BOX_H, rx: 10 })}
  ${text(b.x + 16, b.y + 29, b.title, { size: 14, weight: 600, fill: p.fg })}
  ${tag}
  ${lines}`;
}

/**
 * @param {import("./kit.mjs").Palette} p
 * @returns {string} the machine boundary and the supervisor bar
 */
function machine(p) {
  const x = 196;
  const w = 610;
  return `<rect x="${x + 0.5}" y="4.5" width="${w - 1}" height="${H - 9}" rx="16" fill="none" stroke="${p.line}" stroke-opacity="${p.line_op}" stroke-dasharray="4 5"/>
  ${text(C1.x, 34, "Your machine, bound to 127.0.0.1", { size: 12.5, fill: p.faint })}
  ${panel(p, { x: C1.x, y: 50, w: C2.x + C2.w - C1.x, h: 46, rx: 10 })}
  ${text(C1.x + 16, 78, "tapin start", { font: "mono", size: 13, weight: 600, fill: p.fg })}
  ${text(C1.x + 126, 78, "supervisor: lock, tokens, both children, stops all", { font: "mono", size: 11.5, fill: p.muted })}`;
}

/**
 * @param {import("./kit.mjs").Palette} p
 * @returns {string} the six boxes
 */
function boxes(p) {
  return [
    box(p, { ...LEFT, y: ROW_A, title: "Agent", lines: ["MCP or HTTP", "agent token"] }),
    box(p, {
      ...LEFT,
      y: ROW_B,
      title: "Your phone",
      lines: ["one-use pair link", "via tailscale"],
    }),
    box(p, {
      ...C1,
      y: ROW_A,
      title: "Gate",
      tag: ":9340",
      lines: ["browser session, states", "agent locked until Done"],
    }),
    box(p, {
      ...C2,
      y: ROW_A,
      title: "Browser engine",
      tag: "+ guard",
      lines: ["camoufox or chromium", "https, chosen sites only"],
    }),
    box(p, {
      ...C1,
      y: ROW_B,
      title: "UI server",
      tag: ":9341",
      lines: ["phone page, pairing, unlock", "proxies phone routes only"],
    }),
    box(p, {
      ...C2,
      y: ROW_B,
      title: "Vault",
      tag: "0700",
      lines: ["AES-256-GCM, scrypt", "totp, passkey, lockout"],
    }),
    box(p, { ...RIGHT, y: ROW_A, title: "Sites you open", lines: ["public https", "hosts only"] }),
  ].join("\n  ");
}

/**
 * @param {import("./kit.mjs").Palette} p
 * @returns {string} the connectors and their labels
 */
function wires(p) {
  const midA = ROW_A + BOX_H / 2;
  const midB = ROW_B + BOX_H / 2;
  const c1r = C1.x + C1.w;
  const c2r = C2.x + C2.w;
  const proxyX = C1.x + 90;
  const gapY = (ROW_A + BOX_H + ROW_B) / 2;
  const vaultX = C2.x + 70;
  return `${wire(`M${LEFT.w + 2} ${midA} H ${C1.x - 4}`, p.wire)}
  ${wire(`M${LEFT.w + 2} ${midB} H ${C1.x - 4}`, p.accent)}
  ${wire(`M${proxyX} ${ROW_B - 2} V ${ROW_A + BOX_H + 4}`, p.muted, { opacity: 0.7 })}
  ${text(proxyX - 10, gapY + 4, "phone routes", { font: "mono", size: 10.5, fill: p.faint, anchor: "end" })}
  ${wire(`M${c1r + 2} ${midA} H ${C2.x - 4}`, p.muted, { opacity: 0.7 })}
  ${wire(`M${c2r + 2} ${midA} H ${RIGHT.x - 4}`, p.muted, { opacity: 0.7 })}
  ${wire(`M${c1r + 2} ${midB} H ${C2.x - 4}`, p.accent)}
  ${text((c1r + C2.x) / 2, midB - 9, "unlock", { font: "mono", size: 10.5, fill: p.faint, anchor: "middle" })}
  ${wire(`M${c1r - 30} ${ROW_A + BOX_H + 2} V ${gapY} H ${vaultX} V ${ROW_B - 4}`, p.muted, { opacity: 0.7 })}
  ${text(vaultX + 10, gapY + 4, "open, save", { font: "mono", size: 10.5, fill: p.faint })}`;
}

/**
 * @param {import("./kit.mjs").Palette} p
 * @returns {string} SVG source
 */
export function arch(p) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="tapin architecture. On your machine, bound to 127.0.0.1, tapin start runs a supervisor that takes the lock, mints the tokens and starts two children. The agent reaches the gate on port 9340 with the agent token; the gate owns the browser session and keeps the agent locked until Done. The gate drives the browser engine, camoufox or chromium, whose guard allows https and the chosen sites only. Your phone reaches the UI server on port 9341 through a one-use pair link over tailscale; the UI server serves the phone page, runs pairing and unlock against the vault, and proxies only the phone routes to the gate. The gate opens and saves the AES-256-GCM vault.">
  <title>tapin architecture</title>
  <defs>${fonts()}</defs>
  ${machine(p)}
  ${boxes(p)}
  ${wires(p)}
</svg>
`;
}
