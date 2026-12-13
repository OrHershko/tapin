/**
 * Generate the README diagrams as SVG, one pair per theme.
 *
 *   node scripts/gen-readme-svg.mjs     # writes assets/*.svg
 *
 * Why a script and not hand-edited SVG: the dark and light variants must stay identical apart
 * from colour, so every shape is written once and painted from a palette object. GitHub renders
 * these through <picture>, which means each file must be a self-contained SVG: no scripts, no
 * external CSS, no remote fonts (GitHub strips them). Animations are CSS @keyframes inside the
 * file and stop under prefers-reduced-motion. Every element sits inside the viewBox, so nothing
 * clips at any rendered width, and all text is real <text>, so it stays selectable.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT = path.join(ROOT, "assets");

const SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'DejaVu Sans', sans-serif";
const MONO = "ui-monospace, Menlo, Consolas, 'DejaVu Sans Mono', monospace";

const DARK = {
  bg0: "#080a0f",
  bg1: "#0c1017",
  card: "#141a25",
  row: "#0f141d",
  line: "#ffffff",
  line_op: "0.09",
  hair: "0.07",
  fg: "#f4f5f7",
  muted: "#8b93a3",
  faint: "#5f6778",
  accent: "#34d399",
  accent_soft: "#6ee7b7",
  accent_fill: "rgba(52,211,153,0.10)",
  accent_line: "rgba(52,211,153,0.50)",
  on_accent: "#04150f",
  wire: "#38bdf8",
  wire_fill: "rgba(56,189,248,0.10)",
  wire_line: "rgba(56,189,248,0.45)",
  warn: "#f5b544",
  screen: "#0a0e15",
};

const LIGHT = {
  bg0: "#ffffff",
  bg1: "#f5f7f9",
  card: "#ffffff",
  row: "#f7f9fb",
  line: "#0f172a",
  line_op: "0.10",
  hair: "0.08",
  fg: "#101827",
  muted: "#59636f",
  faint: "#8d97a4",
  accent: "#0f9d76",
  accent_soft: "#12b489",
  accent_fill: "rgba(15,157,118,0.08)",
  accent_line: "rgba(15,157,118,0.42)",
  on_accent: "#ffffff",
  wire: "#0b7fb8",
  wire_fill: "rgba(11,127,184,0.07)",
  wire_line: "rgba(11,127,184,0.34)",
  warn: "#a15c07",
  screen: "#eef1f5",
};

/** One status row inside a card: a caption, an optional dot, an optional right-hand value. */
function row(p, { x, y, w, label, value, dot, accent }) {
  const box = accent
    ? `fill="${p.accent_fill}" stroke="${p.accent_line}" stroke-width="1"`
    : `fill="${p.row}" stroke="${p.line}" stroke-opacity="${p.hair}"`;
  const dotEl = dot
    ? `<circle class="live" cx="${x + 13}" cy="${y + 15}" r="3.2" fill="${p.accent}"/>`
    : "";
  const textX = dot ? x + 24 : x + 12;
  const valueEl = value
    ? `<text x="${x + w - 12}" y="${y + 19}" text-anchor="end" class="mono" font-size="${
        accent ? 12 : 11.5
      }" fill="${accent ? p.muted : p.faint}">${value}</text>`
    : "";
  return `<rect x="${x}" y="${y}" width="${w}" height="30" rx="8" ${box}/>
  ${dotEl}<text x="${textX}" y="${y + 19}" class="mono" font-size="${
    accent ? 13 : 12.5
  }" fill="${accent ? p.accent : p.muted}">${label}</text>
  ${valueEl}`;
}

/** A line of muted body copy inside a card. */
function body(p, x, y, lines) {
  return lines
    .map(
      (line, i) =>
        `<text x="${x}" y="${y + i * 18}" class="sans" font-size="13" fill="${p.muted}">${line}</text>`,
    )
    .join("\n  ");
}

/** Card 1 of the hero: the agent side. */
function heroAgent(p) {
  return `<rect x="24" y="56" width="252" height="272" rx="14" fill="${p.card}" stroke="${p.line}" stroke-opacity="${p.line_op}"/>
  <text x="44" y="84" class="mono" font-size="11" letter-spacing="1.4" fill="${p.faint}">YOUR AGENT</text>
  <text x="44" y="112" class="sans" font-size="16" font-weight="650" fill="${p.fg}">MCP or HTTP</text>
  ${row(p, { x: 44, y: 128, w: 212, label: "tapin_status" })}
  ${row(p, { x: 44, y: 164, w: 212, label: "tapin_click" })}
  ${row(p, { x: 44, y: 200, w: 212, label: "NEEDS_HUMAN", value: "login", accent: true })}
  ${body(p, 44, 258, ["Tools answer, they do not", "fail. There is no scraping", "and no stealth layer."])}`;
}

/** Card 2 of the hero: the local stack. */
function heroStack(p) {
  return `<rect x="316" y="56" width="252" height="272" rx="14" fill="${p.card}" stroke="${p.line}" stroke-opacity="${p.line_op}"/>
  <text x="336" y="84" class="mono" font-size="11" letter-spacing="1.4" fill="${p.faint}">LOCAL STACK</text>
  <text x="336" y="112" class="sans" font-size="16" font-weight="650" fill="${p.fg}">one command</text>
  ${row(p, { x: 336, y: 128, w: 212, label: "gate 127.0.0.1:9340", dot: true })}
  ${row(p, { x: 336, y: 164, w: 212, label: "ui 127.0.0.1:9341", dot: true })}
  ${row(p, { x: 336, y: 200, w: 212, label: "vault 0700", value: "AES-256-GCM" })}
  ${body(p, 336, 258, ["Two roles, two tokens.", "Loopback only, no relay,", "no account, no telemetry."])}`;
}

/** The phone toolbar inside card 3: six small buttons. */
function heroToolbar(p) {
  const buttons = [
    ["github", 696, 52],
    ["\u2190", 752, 24],
    ["\u2191", 780, 24],
    ["\u21b5", 808, 24],
    ["tab", 836, 40],
    ["enter", 880, 60],
  ];
  return buttons
    .map(
      ([label, x, w]) =>
        `<rect x="${x}" y="96" width="${w}" height="20" rx="6" fill="${p.row}" stroke="${
          p.line
        }" stroke-opacity="${p.line_op}"/>
  <text x="${x + w / 2}" y="110" text-anchor="middle" class="mono" font-size="9" fill="${p.muted}">${label}</text>`,
    )
    .join("\n  ");
}

/** Card 3 of the hero: the owner's phone. */
function heroPhone(p) {
  return `<rect x="676" y="56" width="300" height="272" rx="14" fill="${p.card}" stroke="${p.line}" stroke-opacity="${p.line_op}"/>
  <text x="696" y="84" class="mono" font-size="11" letter-spacing="1.4" fill="${p.accent}">OWNER PHONE</text>
  <text x="956" y="84" text-anchor="end" class="mono" font-size="10" fill="${p.faint}">any browser</text>
  ${heroToolbar(p)}
  <text x="696" y="132" class="mono" font-size="9" fill="${p.faint}">github.com \u00b7 signed in \u00b7 30 min left</text>
  <rect x="696" y="142" width="260" height="100" rx="9" fill="${p.screen}" stroke="${p.line}" stroke-opacity="${p.hair}"/>
  <rect x="708" y="154" width="92" height="9" rx="4.5" fill="${p.fg}" fill-opacity="0.55"/>
  <rect x="708" y="172" width="216" height="6" rx="3" fill="${p.fg}" fill-opacity="0.15"/>
  <rect x="708" y="184" width="168" height="6" rx="3" fill="${p.fg}" fill-opacity="0.15"/>
  <rect x="708" y="202" width="104" height="26" rx="7" fill="${p.card}" stroke="${p.line}" stroke-opacity="0.14"/>
  <text x="718" y="219" class="mono" font-size="8.5" fill="${p.faint}">you type here</text>
  <circle class="tap" cx="884" cy="215" r="10" fill="none" stroke="${p.accent}" stroke-width="1.6"/>
  <rect x="696" y="254" width="150" height="26" rx="7" fill="${p.row}" stroke="${p.line}" stroke-opacity="${p.line_op}"/>
  <text x="708" y="271" class="mono" font-size="9" fill="${p.faint}">type a reply...</text>
  <rect x="854" y="254" width="102" height="26" rx="7" fill="${p.wire_fill}" stroke="${p.wire_line}"/>
  <text x="905" y="271" text-anchor="middle" class="sans" font-size="10.5" font-weight="600" fill="${p.wire}">Send</text>
  <rect x="696" y="288" width="260" height="28" rx="8" fill="url(#done)"/>
  <text x="826" y="306" text-anchor="middle" class="sans" font-size="11.5" font-weight="700" fill="${p.on_accent}">Done</text>`;
}

/** The three arrows between the hero cards: one in, a labelled pair out and back. */
function heroArrows(p) {
  return `<path class="flow" d="M280 192 H 312" fill="none" stroke="${p.wire}" stroke-width="1.5" stroke-opacity="0.85" marker-end="url(#bw)"/>
  <path class="flow" d="M572 168 H 672" fill="none" stroke="${p.accent}" stroke-width="1.5" stroke-opacity="0.85" marker-end="url(#ag)"/>
  <text x="622" y="158" class="mono" font-size="10" text-anchor="middle" fill="${p.accent}">pair link</text>
  <path class="flow-r" d="M672 216 H 572" fill="none" stroke="${p.wire}" stroke-width="1.4" stroke-opacity="0.75" marker-end="url(#bw)"/>
  <text x="622" y="232" class="mono" font-size="10" text-anchor="middle" fill="${p.muted}">tap, type, Done</text>`;
}

/** Shared <defs> for the hero: classes, gradients and arrowheads. */
function heroDefs(p) {
  return `<defs>
    <style>
      .sans { font-family: ${SANS}; }
      .mono { font-family: ${MONO}; }
      .flow { stroke-dasharray: 5 5; animation: f 1.5s linear infinite; }
      .flow-r { stroke-dasharray: 5 5; animation: f 1.9s linear infinite; }
      .live { animation: live 2.6s ease-in-out infinite; }
      .tap { animation: tap 5.6s cubic-bezier(.4,0,.2,1) infinite; transform-box: fill-box; transform-origin: center; }
      @keyframes f { from { stroke-dashoffset: 20; } to { stroke-dashoffset: 0; } }
      @keyframes live { 0%, 100% { opacity: 1; } 50% { opacity: .3; } }
      @keyframes tap { 0%, 58%, 100% { opacity: 0; transform: scale(1); }
                       64% { opacity: 1; transform: scale(1); }
                       72% { opacity: .85; transform: scale(.82); }
                       82% { opacity: 0; transform: scale(1.45); } }
      @media (prefers-reduced-motion: reduce) { .flow, .flow-r, .live, .tap { animation: none; } }
    </style>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${p.bg0}"/>
      <stop offset="100%" stop-color="${p.bg1}"/>
    </linearGradient>
    <linearGradient id="done" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${p.accent_soft}"/>
      <stop offset="100%" stop-color="${p.accent}"/>
    </linearGradient>
    <marker id="bw" viewBox="0 0 8 8" refX="7.2" refY="4" markerWidth="7" markerHeight="7" orient="auto">
      <path d="M0 0 L8 4 L0 8 z" fill="${p.wire}"/>
    </marker>
    <marker id="ag" viewBox="0 0 8 8" refX="7.2" refY="4" markerWidth="7" markerHeight="7" orient="auto">
      <path d="M0 0 L8 4 L0 8 z" fill="${p.accent}"/>
    </marker>
  </defs>`;
}

/**
 * The hero: the agent, the local stack, the owner's phone.
 * @param {typeof DARK} p palette
 * @returns {string} SVG source
 */
function hero(p) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 380" width="1000" height="380" role="img" aria-label="tapin flow. An agent talks to a local stack: a gate on 127.0.0.1:9340 that owns the browser session, a UI server on 127.0.0.1:9341, and an encrypted vault. When a step needs the owner, a one-use pair link opens the phone page; the owner unlocks, taps and types in the streamed browser, presses Done, and the agent continues in the same session.">
  <title>tapin: the agent, the local stack, the owner's phone</title>
  <desc>Three cards. Left: an agent calls tapin tools over MCP or HTTP and gets 200, or 403 locked, or a NEEDS_HUMAN answer instead of a failure. Middle: one local stack with a gate, a UI server and an AES-256-GCM vault, loopback only. Right: the owner's phone with the streamed page, a short-lived pair link, and a Done button.</desc>
  ${heroDefs(p)}
  <rect x="0.5" y="0.5" width="999" height="379" rx="18" fill="url(#bg)" stroke="${p.line}" stroke-opacity="${p.line_op}"/>
  ${heroAgent(p)}
  ${heroStack(p)}
  ${heroArrows(p)}
  ${heroPhone(p)}
</svg>
`;
}

/**
 * A plain box with a small caption and a title. `tight` is for the short peer cards, where the
 * two lines have to sit higher or the title ends up 5px off the bottom edge.
 */
function box(p, { x, y, w, h, caption, title, sub, accent, rx, tight }) {
  const stroke = accent
    ? `stroke="${p.accent_line}"`
    : `stroke="${p.line}" stroke-opacity="${p.line_op}"`;
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx ?? 13}" fill="${p.card}" ${stroke}/>
  <text x="${x + 20}" y="${y + (tight ? 25 : 26)}" class="mono" font-size="10.5" letter-spacing="1.3" fill="${
    accent ? p.accent : p.faint
  }">${caption}</text>
  <text x="${x + 20}" y="${y + (tight ? 51 : 52)}" class="sans" font-size="${sub ? 15 : 14}" font-weight="650" fill="${p.fg}">${title}</text>
  ${sub ?? ""}`;
}

/** Muted mono detail lines inside a box. */
function detail(p, x, y, lines) {
  return lines
    .map(
      (line, i) =>
        `<text x="${x}" y="${y + i * 16}" class="mono" font-size="11.5" fill="${p.muted}">${line}</text>`,
    )
    .join("\n  ");
}

/** The architecture middle column: gate and UI server, with the engine and vault beside them. */
function archCore(p) {
  return `${box(p, { x: 244, y: 44, w: 248, h: 112, caption: "GATE", title: "127.0.0.1:9340", accent: true, sub: detail(p, 264, 118, ["browser session, state machine", "agent token, owns the browser"]) })}
  ${box(p, { x: 244, y: 200, w: 248, h: 112, caption: "UI SERVER", title: "127.0.0.1:9341", sub: detail(p, 264, 274, ["phone page, pairing, unlock", "phone token, fixed proxy list"]) })}
  ${box(p, { x: 532, y: 44, w: 228, h: 112, caption: "ENGINE + GUARD", title: "camoufox or chromium", sub: detail(p, 552, 118, ["https and public hosts only", "main frame: chosen sites"]) })}
  ${box(p, { x: 532, y: 200, w: 228, h: 112, caption: "VAULT, 0700", title: "AES-256-GCM", sub: detail(p, 552, 274, ["scrypt(passphrase)", "totp, passkey, lockout"]) })}`;
}

/** The architecture side columns: supervisor on the left, the three peers on the right. */
function archSides(p) {
  const peer = (y, caption, title, accent) =>
    box(p, { x: 790, y, w: 186, h: 68, caption, title, accent, rx: 12, tight: true });
  return `${box(p, { x: 24, y: 114, w: 190, h: 128, caption: "ONE COMMAND", title: "tapin start", sub: detail(p, 44, 190, ["supervisor, foreground", "run/stack.lock", "stops all on exit"]) })}
  ${peer(44, "AGENT", "MCP client or HTTP")}
  ${peer(128, "OWNER PHONE", "one-use pair link", true)}
  ${peer(212, "OPTIONAL", "tailscale serve (https)")}`;
}

/** One arrow: a dashed path plus the marker that matches its colour. */
function arrow(p, d, colour, opacity, kind) {
  const marker = kind === "opt" ? "mm" : colour === p.wire ? "mw" : "mg";
  return `<path class="${kind}" d="${d}" fill="none" stroke="${colour}" stroke-width="1.4" stroke-opacity="${opacity}" marker-end="url(#${marker})"/>`;
}

/**
 * The architecture arrows.
 *
 * The engine/vault column sits between the gate/UI and the peers, so a peer route cannot run
 * straight through unless it uses a clear band. The three bands are the top margin (y=24), the
 * gap between the two card rows (y=162, which is where the phone peer sits) and the bottom
 * margin (y=340): one peer per band, which is also why the peer cards are spaced that way.
 * The engine and vault hang off the gate and the UI on their own short arrows, so nothing has
 * to be routed across them.
 */
function archWires(p) {
  return `${arrow(p, "M214 146 H 232 V 100 H 240", p.wire, "0.8", "flow")}
  ${arrow(p, "M214 210 H 220 V 256 H 240", p.wire, "0.8", "flow")}
  ${arrow(p, "M300 198 V 160", p.wire, "0.5", "opt")}
  <text x="308" y="186" class="mono" font-size="9" fill="${p.faint}">proxy</text>
  ${arrow(p, "M492 100 H 528", p.accent, "0.8", "flow")}
  ${arrow(p, "M492 256 H 528", p.accent, "0.8", "flow")}
  ${arrow(p, "M790 78 H 778 V 24 H 368 V 40", p.wire, "0.75", "flow")}
  ${arrow(p, "M790 162 H 460 V 196", p.accent, "0.8", "flow")}
  ${arrow(p, "M790 246 H 770 V 340 H 340 V 316", p.muted, "0.45", "opt")}`;
}

/** Architecture <defs>: classes, gradient and arrowheads. */
function archDefs(p) {
  return `<defs>
    <style>
      .sans { font-family: ${SANS}; }
      .mono { font-family: ${MONO}; }
      .flow { stroke-dasharray: 5 5; animation: f 1.6s linear infinite; }
      .opt { stroke-dasharray: 3 5; animation: f 2.4s linear infinite; }
      @keyframes f { from { stroke-dashoffset: 20; } to { stroke-dashoffset: 0; } }
      @media (prefers-reduced-motion: reduce) { .flow, .opt { animation: none; } }
    </style>
    <linearGradient id="bg2" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${p.bg0}"/>
      <stop offset="100%" stop-color="${p.bg1}"/>
    </linearGradient>
    <marker id="mw" viewBox="0 0 8 8" refX="7.2" refY="4" markerWidth="6.5" markerHeight="6.5" orient="auto">
      <path d="M0 0 L8 4 L0 8 z" fill="${p.wire}"/>
    </marker>
    <marker id="mg" viewBox="0 0 8 8" refX="7.2" refY="4" markerWidth="6.5" markerHeight="6.5" orient="auto">
      <path d="M0 0 L8 4 L0 8 z" fill="${p.accent}"/>
    </marker>
    <marker id="mm" viewBox="0 0 8 8" refX="7.2" refY="4" markerWidth="6.5" markerHeight="6.5" orient="auto">
      <path d="M0 0 L8 4 L0 8 z" fill="${p.muted}"/>
    </marker>
  </defs>`;
}

/**
 * The architecture: one supervisor, two children, the engine and the vault.
 * @param {typeof DARK} p palette
 * @returns {string} SVG source
 */
function arch(p) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 372" width="1000" height="372" role="img" aria-label="tapin architecture. tapin start runs a supervisor that spawns a gate on 127.0.0.1:9340 and a UI server on 127.0.0.1:9341. The gate owns the browser engine, the navigation guard and the vault writes. The UI server serves the phone page, runs pairing and the unlock gate, and proxies a fixed phone route list to the gate. An optional tailscale serve child maps the UI to https for the phone.">
  <title>tapin architecture</title>
  <desc>One supervisor command starts two children. The gate owns the browser session, the navigation guard and the vault. The UI server serves the phone page, runs pairing and the vault unlock gate, and proxies only the phone routes to the gate. Secrets travel to the children on stdin, never in argv or the environment. The optional tailscale serve child maps the UI to an https host the phone can reach.</desc>
  ${archDefs(p)}
  <rect x="0.5" y="0.5" width="999" height="371" rx="18" fill="url(#bg2)" stroke="${p.line}" stroke-opacity="${p.line_op}"/>
  ${archSides(p)}
  ${archCore(p)}
  ${archWires(p)}
</svg>
`;
}

/**
 * The mark: a 72 px rounded tile with the gate glyph.
 * @param {typeof DARK} p palette
 * @returns {string} SVG source
 */
function mark(p) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 72 72" width="72" height="72" role="img" aria-label="tapin">
  <rect x="0" y="0" width="72" height="72" rx="18" fill="${p.accent}"/>
  <rect x="19" y="17" width="34" height="38" rx="6" fill="none" stroke="${p.on_accent}" stroke-width="3.4" stroke-opacity="0.9"/>
  <path d="M30 17 V 55" stroke="${p.on_accent}" stroke-width="3.4" stroke-linecap="round"/>
  <circle cx="44" cy="36" r="4.2" fill="${p.on_accent}"/>
</svg>
`;
}

for (const [theme, palette] of [
  ["dark", DARK],
  ["light", LIGHT],
]) {
  for (const [stem, draw] of [
    ["hero", hero],
    ["arch", arch],
    ["mark", mark],
  ]) {
    fs.mkdirSync(OUT, { recursive: true });
    const target = path.join(OUT, `${stem}-${theme}.svg`);
    const svg = draw(palette);
    fs.writeFileSync(target, svg);
    process.stdout.write(`wrote ${path.relative(ROOT, target)} (${svg.length} bytes)\n`);
  }
}
