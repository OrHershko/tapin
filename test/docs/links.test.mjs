import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/**
 * Every markdown file in the repo root and docs/ (recursive).
 * @returns {string[]} absolute paths
 */
function markdownFiles() {
  /** @type {string[]} */
  const out = [];
  for (const entry of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".md")) out.push(path.join(ROOT, entry.name));
  }
  const docs = path.join(ROOT, "docs");
  /** @param {string} dir */
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".md")) out.push(full);
    }
  };
  walk(docs);
  return out.sort();
}

/**
 * Strip fenced code blocks and inline code spans so links inside code are not checked.
 * @param {string} text
 * @returns {string}
 */
function stripCode(text) {
  return text.replace(/```[\s\S]*?```/g, "``").replace(/`[^`\n]*`/g, "``");
}

/**
 * GitHub heading-slug rules: lowercase, drop punctuation except word chars/hyphen/space
 * (underscore is a word char), spaces become hyphens, repeats get -1, -2 suffixes.
 * @param {string} heading
 * @returns {string}
 */
export function slugify(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\p{Pc}\- ]/gu, "")
    .replace(/ /g, "-");
}

/**
 * @param {string} file markdown file
 * @returns {string[]} the anchor slugs of all headings in the file
 */
function anchorsOf(file) {
  // A CRLF checkout (git autocrlf) must parse exactly like the LF one: `.` does not match \r.
  const text = fs.readFileSync(file, "utf8").replaceAll("\r\n", "\n");
  /** @type {Map<string, number>} */
  const seen = new Map();
  /** @type {string[]} */
  const out = [];
  for (const line of text.split("\n")) {
    const m = /^#{1,6}\s+(.*)$/.exec(line);
    if (!m) continue;
    const base = slugify(m[1]);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.push(n === 0 ? base : `${base}-${n}`);
  }
  return out;
}

/**
 * All markdown link targets in a file (images included), code spans excluded.
 * @param {string} file
 * @returns {string[]}
 */
function linkTargetsOf(file) {
  const text = stripCode(fs.readFileSync(file, "utf8").replaceAll("\r\n", "\n"));
  /** @type {string[]} */
  const out = [];
  for (const m of text.matchAll(/\]\(([^)\s]+)/g)) out.push(m[1]);
  return out;
}

test("every relative markdown link and #anchor resolves (GitHub slug rules)", () => {
  const files = markdownFiles();
  assert.ok(files.length >= 10, "found the markdown files");
  /** @type {string[]} */
  const broken = [];
  for (const file of files) {
    for (const target of linkTargetsOf(file)) {
      if (/^(https?:|mailto:|data:)/i.test(target)) continue;
      const hash = target.indexOf("#");
      const filePart = hash === -1 ? target : target.slice(0, hash);
      const frag = hash === -1 ? null : target.slice(hash + 1);
      let resolved = file;
      if (filePart !== "") {
        resolved = path.resolve(path.dirname(file), decodeURIComponent(filePart));
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
          broken.push(`${path.relative(ROOT, file)}: link target ${filePart} does not exist`);
          continue;
        }
      }
      if (frag !== null && frag !== "") {
        if (!anchorsOf(resolved).includes(frag)) {
          broken.push(
            `${path.relative(ROOT, file)}: anchor #${frag} not found in ${path.relative(ROOT, resolved)}`,
          );
        }
      }
    }
  }
  assert.deepEqual(broken, [], `broken links:\n${broken.join("\n")}`);
});

test("slugify follows the GitHub rules used by the link checker", () => {
  assert.equal(slugify("5. Pairing link"), "5-pairing-link");
  assert.equal(slugify("9. Vault crypto and lockout"), "9-vault-crypto-and-lockout");
  assert.equal(slugify("8. Navigation guard"), "8-navigation-guard");
  assert.equal(slugify("ui.pairFragment"), "uipairfragment");
});
