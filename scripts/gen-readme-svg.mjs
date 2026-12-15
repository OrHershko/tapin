/**
 * Generate the README diagrams as SVG, one pair per theme.
 *
 *   node scripts/gen-readme-svg.mjs     # writes assets/{hero,arch,mark}-{dark,light}.svg
 *
 * Why a script and not hand-edited SVG: the dark and light variants must stay identical apart
 * from colour, so every shape is written once (scripts/readme-svg/) and painted from a palette.
 * GitHub renders these through <picture> as an <img>, which means each file must be
 * self-contained: no scripts, no external CSS, no remote fonts, no linked images (the hero
 * embeds its phone screenshot, assets/hero-phone.jpg, as a data URL). The diagrams are static
 * and have no background of their own, so they sit on the page colour in both themes. All text
 * is real <text>, so it stays selectable.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { arch } from "./readme-svg/arch.mjs";
import { hero } from "./readme-svg/hero.mjs";
import { DARK, LIGHT } from "./readme-svg/kit.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT = path.join(ROOT, "assets");

/**
 * The mark: a 72 px rounded tile with the gate glyph.
 * @param {import("./readme-svg/kit.mjs").Palette} p palette
 * @returns {string} SVG source
 */
function mark(p) {
  const ink = p === DARK ? "#04150f" : "#ffffff";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 72 72" width="72" height="72" role="img" aria-label="tapin">
  <rect x="0" y="0" width="72" height="72" rx="18" fill="${p.accent}"/>
  <rect x="19" y="17" width="34" height="38" rx="6" fill="none" stroke="${ink}" stroke-width="3.4" stroke-opacity="0.9"/>
  <path d="M30 17 V 55" stroke="${ink}" stroke-width="3.4" stroke-linecap="round"/>
  <circle cx="44" cy="36" r="4.2" fill="${ink}"/>
</svg>
`;
}

const phoneJpeg = fs.readFileSync(path.join(OUT, "hero-phone.jpg")).toString("base64");

/** @type {Array<[string, (p: import("./readme-svg/kit.mjs").Palette) => string]>} */
const DRAWINGS = [
  ["hero", (p) => hero(p, phoneJpeg)],
  ["arch", arch],
  ["mark", mark],
];

fs.mkdirSync(OUT, { recursive: true });
for (const [theme, palette] of [
  ["dark", DARK],
  ["light", LIGHT],
]) {
  for (const [stem, draw] of DRAWINGS) {
    const target = path.join(OUT, `${stem}-${theme}.svg`);
    const svg = draw(/** @type {import("./readme-svg/kit.mjs").Palette} */ (palette));
    fs.writeFileSync(target, svg);
    process.stdout.write(`wrote ${path.relative(ROOT, target)} (${svg.length} bytes)\n`);
  }
}
