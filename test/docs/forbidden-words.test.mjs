import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** Words that must never appear in tracked markdown (case-insensitive). */
const FORBIDDEN_WORDS = [
  "stealth",
  "undetectable",
  "bypass",
  "evade",
  "anti-bot",
  "hermes",
  "agentry",
  "pontera",
  "1password",
];
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/;

/**
 * Exact sentences that may appear in tracked markdown: the README NOT-list sentence and the
 * single passkey-testing sentence. A paragraph containing one of these is exempt as a whole;
 * changing those sentences in README.md breaks this test on purpose.
 */
const ALLOWED_SENTENCES = [
  "It is not a scraper, a stealth tool, a CAPTCHA solver, a proxy rotator, a multi-tenant service, and it does not bypass detection.",
  "Passkey unlock is tested with 1Password and Apple Passwords passkeys on iOS; TOTP + passphrase always works.",
];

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
  /** @param {string} dir */
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".md")) out.push(full);
    }
  };
  walk(path.join(ROOT, "docs"));
  return out.sort();
}

test("no tracked markdown contains forbidden words or email addresses", () => {
  const files = markdownFiles();
  assert.ok(files.length >= 10, "found the markdown files");
  /** @type {string[]} */
  const violations = [];
  for (const file of files) {
    const paragraphs = fs.readFileSync(file, "utf8").split(/\n\s*\n/);
    paragraphs.forEach((paragraph, pIndex) => {
      const joined = paragraph.replace(/\s+/g, " ").trim();
      if (ALLOWED_SENTENCES.some((s) => joined.includes(s))) return;
      for (const line of paragraph.split("\n")) {
        const trimmed = line.trim();
        for (const word of FORBIDDEN_WORDS) {
          if (trimmed.toLowerCase().includes(word)) {
            violations.push(
              `${path.relative(ROOT, file)}: paragraph ${pIndex + 1}: contains "${word}"`,
            );
          }
        }
        if (EMAIL_RE.test(trimmed)) {
          violations.push(
            `${path.relative(ROOT, file)}: paragraph ${pIndex + 1}: contains an email address`,
          );
        }
      }
    });
  }
  assert.deepEqual(violations, [], `forbidden content:\n${violations.join("\n")}`);
});

test("the allow-listed sentences live where they are expected", () => {
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8").replace(/\s+/g, " ");
  for (const sentence of ALLOWED_SENTENCES) {
    assert.ok(
      readme.includes(sentence),
      `README contains the allow-listed sentence: ${sentence.slice(0, 40)}...`,
    );
  }
});
