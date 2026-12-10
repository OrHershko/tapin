import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { renderPage } from "../../src/ui/page/index.mjs";

const ROOT = new URL("../../", import.meta.url);

/**
 * @param {string} rel path relative to the repo root
 * @returns {string}
 */
function readText(rel) {
  return fs.readFileSync(new URL(rel, ROOT), "utf8");
}

/**
 * @param {string} rel
 * @returns {Record<string, string>}
 */
function readJson(rel) {
  return JSON.parse(readText(rel));
}

const en = readJson("src/ui/page/locales/en.json");
const he = readJson("src/ui/page/locales/he.json");
const HEBREW = /[\u0590-\u05FF]/;

test("en and he have exactly the same keys", () => {
  assert.deepEqual(Object.keys(he).sort(), Object.keys(en).sort());
});

test("all locale values are non-empty strings", () => {
  for (const [locale, dict] of [
    ["en", en],
    ["he", he],
  ]) {
    for (const [key, value] of Object.entries(dict)) {
      assert.equal(typeof value, "string", `${locale}:${key} must be a string`);
      assert.ok(value.trim() !== "", `${locale}:${key} must not be empty`);
    }
  }
});

test("Hebrew appears only in he.json, never in en.json or any live source file", () => {
  assert.ok(!HEBREW.test(JSON.stringify(en)), "en.json must not contain Hebrew");
  assert.ok(HEBREW.test(JSON.stringify(he)), "he.json must contain Hebrew");
  const dirs = ["src", "test", "docs", "sites"];
  const extra = ["package.json", "README.md"];
  /** @type {string[]} */
  const offenders = [];
  /** @param {string} rel */
  const scan = (rel) => {
    if (rel === "src/ui/page/locales/he.json") return;
    const text = readText(rel);
    if (HEBREW.test(text)) offenders.push(rel);
  };
  /** @param {string} dir */
  const walk = (dir) => {
    for (const entry of fs.readdirSync(new URL(dir, ROOT), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else scan(rel);
    }
  };
  for (const d of dirs) walk(d);
  for (const f of extra) if (fs.existsSync(new URL(f, ROOT))) scan(f);
  assert.deepEqual(offenders, []);
});

test("no personal or app-specific wording in the page area", () => {
  const banned = new RegExp(["1pa" + "ssword", "agent" + "ry", "her" + "mes"].join("|"), "i");
  const files = [
    "src/ui/page/index.mjs",
    "src/ui/page/template.mjs",
    "src/ui/page/assets.mjs",
    "src/ui/page/client/page.js",
    "src/ui/page/client/page.css",
    "src/ui/page/locales/en.json",
    "test/ui-page/fake-dom.mjs",
    "test/ui-page/locales.test.mjs",
    "test/ui-page/render.test.mjs",
    "test/ui-page/client.test.mjs",
  ];
  for (const f of files) assert.ok(!banned.test(readText(f)), `${f} contains banned wording`);
});

test("every i18n key is used and every used key exists (en and he)", () => {
  const html = renderPage({
    locale: "en",
    siteLabels: { github: "GitHub" },
    doneRedirect: null,
    nonce: "aa11",
  });
  const pageJs = readText("src/ui/page/client/page.js");
  const template = readText("src/ui/page/template.mjs");
  /** @type {Set<string>} */
  const used = new Set();
  for (const m of html.matchAll(/data-i18n(?:-ph|-alt)?="([^"]+)"/g)) used.add(m[1]);
  for (const m of pageJs.matchAll(/\bt\(\s*"([^"]+)"/g)) used.add(m[1]);
  for (const m of template.matchAll(/\bt\[\s*"([^"]+)"\s*\]/g)) used.add(m[1]);
  for (const m of template.matchAll(/dict\[\s*"([^"]+)"\s*\]/g)) used.add(m[1]);
  const enKeys = new Set(Object.keys(en));
  for (const key of used) {
    assert.ok(enKeys.has(key), `used key ${key} missing from en.json`);
    assert.ok(key in he, `used key ${key} missing from he.json`);
  }
  const unused = [...enKeys].filter((k) => !used.has(k));
  assert.deepEqual(unused, [], `unused locale keys: ${unused.join(", ")}`);
});
