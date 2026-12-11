import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import zlib from "node:zlib";

import { assets, renderPage } from "../../src/ui/page/index.mjs";
import { esc } from "../../src/ui/page/template.mjs";

const ROOT = new URL("../../", import.meta.url);

/**
 * @param {string} rel
 * @returns {string}
 */
function readText(rel) {
  return fs.readFileSync(new URL(rel, ROOT), "utf8");
}

const SITES = { github: "GitHub", example: "Example" };

/**
 * @param {Partial<Parameters<typeof renderPage>[0]>} [over]
 * @returns {string}
 */
function page(over = {}) {
  return renderPage({
    locale: "en",
    siteLabels: SITES,
    doneRedirect: null,
    nonce: "ab12cd34",
    ...over,
  });
}

test("renderPage returns a full HTML document and assets has the two entries", () => {
  const html = page();
  assert.ok(html.startsWith("<!doctype html>"));
  assert.ok(html.trimEnd().endsWith("</html>"));
  assert.ok(assets instanceof Map);
  const js = assets.get("/assets/page.js");
  const css = assets.get("/assets/page.css");
  assert.ok(js && typeof js.body === "string" && js.body.length > 0);
  assert.ok(css && typeof css.body === "string" && css.body.length > 0);
  assert.equal(js.type, "text/javascript; charset=utf-8");
  assert.equal(css.type, "text/css; charset=utf-8");
});

test("every served asset parses: page.js with vm.Script, page.css sanity-checked", () => {
  for (const [path, asset] of assets) {
    assert.ok(path.startsWith("/assets/"), path);
    if (path.endsWith(".js")) {
      const body = String(asset.body);
      new vm.Script(body, { filename: path }); // throws on any syntax error
      assert.ok(!/\.innerHTML\s*=/.test(body), "page.js must not assign innerHTML");
    }
    if (path.endsWith(".css")) {
      const body = String(asset.body);
      assert.ok(!/url\(|@import|https?:/i.test(body), "css must not reference external URLs");
    }
  }
});

test("CSP-safe markup: one external script, one external stylesheet, no inline anything", () => {
  const html = page();
  const scripts = html.match(/<script\b[^>]*>/gi) ?? [];
  assert.equal(scripts.length, 1);
  assert.ok(scripts[0].includes('src="/assets/page.js"'));
  assert.ok(!/<script\b(?![^>]*\bsrc=)[^>]*>/i.test(html), "no inline script bodies");
  assert.ok(!/<style\b/i.test(html), "no inline style blocks");
  assert.ok(!/\sstyle\s*=/i.test(html), "no style= attributes");
  assert.ok(!/\son[a-z]+\s*=/i.test(html), "no inline event handlers");
  assert.ok(!/javascript:/i.test(html));
  assert.ok(!/https?:\/\//i.test(html), "no external URLs in the document");
  const links = html.match(/<link\b[^>]*>/gi) ?? [];
  assert.equal(links.length, 1);
  assert.ok(links[0].includes('href="/assets/page.css"'));
});

test("icons are same-document SVG symbols (scan-smiley, check, caret)", () => {
  const html = page();
  for (const id of ["i-face", "i-check", "i-caret"]) {
    assert.ok(html.includes(`<symbol id="${id}"`), `missing symbol ${id}`);
  }
  assert.ok((html.match(/<use href="#i-/g) ?? []).length >= 3);
});

test("Face ID glyph inherits the primary button's white text colour in every state", () => {
  const html = page();
  const cssAsset = assets.get("/assets/page.css");
  assert.ok(cssAsset);
  const css = String(cssAsset.body);
  /** @type {{ selector: string, body: string }[]} */
  const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({
    selector: m[1].trim(),
    body: m[2],
  }));
  const primary = rules.find((r) => r.selector === ".gate button.pri");
  assert.ok(primary, "missing .gate button.pri rule");
  assert.match(primary.body, /(?:^|\s)color:\s*(?:#fff(?:fff)?|white)\b/i);

  const iconTags = html.match(/<svg class="ic"[^>]*>/g) ?? [];
  assert.ok(iconTags.length >= 3, "expected the icon svgs");
  for (const tag of iconTags) {
    for (const decl of tag.match(/\b(?:fill|stroke)\s*=\s*"([^"]*)"/g) ?? []) {
      assert.match(decl, /=\s*"(?:currentColor|none)"/, `hard-coded icon paint: ${decl}`);
    }
  }
  const icRule = rules
    .filter((r) => r.selector === ".ic")
    .map((r) => r.body)
    .join("\n");
  const glyphPaint =
    iconTags.every((t) => /stroke="currentColor"/.test(t)) ||
    /(?:^|\s)stroke:\s*currentColor\b/.test(icRule);
  assert.ok(glyphPaint, "icon stroke must be currentColor");
  const glyphFill =
    iconTags.every((t) => /fill="currentColor"/.test(t)) ||
    /(?:^|\s)fill:\s*currentColor\b/.test(icRule);
  assert.ok(glyphFill, "icon fill must be currentColor too, or the glyph stays black");

  // No state rule may repaint the glyph or the primary label: currentColor keeps them equal.
  for (const rule of rules) {
    if (!/\.ic\b|button\.pri\b/.test(rule.selector)) continue;
    for (const value of rule.body.match(/(?:color|fill|stroke):\s*([^;]+)/g) ?? []) {
      assert.match(value, /:\s*(?:currentColor|inherit|none|#fff(?:fff)?|white)\b/i, rule.selector);
    }
  }
  const dark = css.match(/@media[^{]*prefers-color-scheme:\s*dark[^{]*\{([\s\S]*?)\n\}/);
  if (dark) {
    assert.ok(!/(?:^|[;{])\s*(?:color|fill|stroke)\s*:/.test(dark[1]), "dark mode repaints");
  }
});

test("server-supplied values are HTML-escaped (XSS payloads in labels, nonce, doneRedirect)", () => {
  const payload = `"><img src=x onerror=alert(1)><script>alert(2)</script>`;
  const html = page({
    siteLabels: { x: payload },
    nonce: `n"><script>alert(3)</script>`,
    doneRedirect: `https://ok.example/a" onmouseover="alert(4)`,
  });
  assert.ok(!html.includes("<script>alert"), "raw script tag leaked");
  assert.ok(!html.includes("<img src=x"), "raw img tag leaked");
  assert.ok(!html.includes('" onmouseover="'), "raw handler attribute leaked");
  assert.ok(html.includes("&lt;script&gt;alert(2)&lt;/script&gt;"), "label must be entity-escaped");
  assert.ok(
    html.includes("&lt;img src=x onerror=alert(1)&gt;"),
    "img payload must be escaped text",
  );
  assert.ok(!html.includes('value="x" on'), "checkbox value must be escaped");
  const m = html.match(/data-nonce="([^"]*)"/);
  assert.ok(m && !String(m[1]).includes("<"), "nonce escaped");
  const d = html.match(/data-done-redirect="([^"]*)"/);
  assert.ok(d && String(d[1]).includes("&quot;"), "doneRedirect escaped");
});

test("doneRedirect is validated at render time; unsafe values are omitted entirely", () => {
  for (const bad of [
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "file:///etc/passwd",
    "//evil.example/done",
    "https://user:pass@evil.example/",
  ]) {
    const html = page({ doneRedirect: bad });
    assert.equal(html.includes("data-done-redirect"), false, bad);
    assert.equal(html.toLowerCase().includes("javascript:"), false, bad);
    assert.equal(html.includes("user:pass"), false, bad);
  }
  const ok = page({ doneRedirect: "https://example.com/done" });
  assert.ok(ok.includes('data-done-redirect="https://example.com/done"'));
  const app = page({ doneRedirect: "myapp://done" });
  assert.ok(app.includes('data-done-redirect="myapp://done"'));
});

test("esc() escapes all five dangerous characters", () => {
  assert.equal(esc(`<a href="x">&'`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
});

test("deterministic output; only the nonce changes it", () => {
  assert.equal(page(), page());
  assert.notEqual(page({ nonce: "ffff0000" }), page());
  assert.equal(page({ locale: "en-US" }), page());
});

test("he renders dir=rtl lang=he with Hebrew strings; unknown locales fall back to en", () => {
  const he = page({ locale: "he" });
  assert.ok(he.includes('lang="he" dir="rtl"'));
  assert.ok(/[\u0590-\u05FF]/.test(he), "hebrew text present");
  assert.ok(he.includes('data-i18n="doc.title"'));
  const heIL = page({ locale: "he-IL" });
  assert.ok(heIL.includes('lang="he" dir="rtl"'));
  const fr = page({ locale: "fr" });
  assert.ok(fr.includes('lang="en" dir="ltr"'));
  assert.ok(!/[\u0590-\u05FF]/.test(fr));
});

test("structure: gate with details site list + live count, one primary button, labels, aria-live, viewport", () => {
  const html = page();
  assert.ok(html.includes('<details class="sd">'));
  assert.ok(html.includes('id="gcnt"'));
  assert.ok((html.match(/class="row"/g) ?? []).length === 2, "one row per site");
  assert.ok(html.includes('class="pri big" id="pk"'));
  assert.ok(html.includes('<label for="gc"'));
  assert.ok(html.includes('<label for="gp"'));
  assert.ok(html.includes('<label for="gp2"'));
  assert.ok(html.includes('autocomplete="one-time-code"'));
  assert.ok(html.includes('autocomplete="current-password"'));
  assert.ok(html.includes('inputmode="numeric"'));
  assert.ok((html.match(/aria-live="polite"/g) ?? []).length >= 2, "status regions");
  assert.ok(html.includes("viewport-fit=cover"));
  assert.ok(html.includes('id="f"'));
  assert.ok(html.includes('id="t"'));
  for (const act of [
    "back",
    "up",
    "down",
    "tab",
    "enter",
    "del",
    "send",
    "sendEnter",
    "showHide",
    "done",
    "manual",
    "lock",
  ]) {
    assert.ok(html.includes(`data-act="${act}"`), `missing control ${act}`);
  }
  assert.ok(html.includes('id="fin"'));
  assert.ok(html.includes('id="gm"'));
});

test("site labels render as text, ids as checkbox values", () => {
  const html = page({ siteLabels: { github: "GitHub" } });
  assert.ok(html.includes('<span class="nm">GitHub</span>'));
  assert.ok(html.includes('value="github"'));
});

test("input validation rejects bad siteLabels", () => {
  assert.throws(
    () =>
      renderPage({
        locale: "en",
        siteLabels: /** @type {Record<string, string>} */ (/** @type {unknown} */ ([])),
        doneRedirect: null,
        nonce: "x",
      }),
    TypeError,
  );
  assert.throws(
    () =>
      renderPage({
        locale: "en",
        siteLabels: /** @type {Record<string, string>} */ (/** @type {unknown} */ ({ a: 5 })),
        doneRedirect: null,
        nonce: "x",
      }),
    TypeError,
  );
});

test("size budget: HTML + JS + CSS gzip < 30 KB", () => {
  const html = page();
  const js = String(assets.get("/assets/page.js")?.body ?? "");
  const css = String(assets.get("/assets/page.css")?.body ?? "");
  const gz = zlib.gzipSync(Buffer.concat([Buffer.from(html), Buffer.from(js), Buffer.from(css)]));
  assert.ok(gz.length < 30 * 1024, `gzip size ${gz.length} must be < 30720`);
});

test("client script contains no eval/Function/document.write", () => {
  const js = readText("src/ui/page/client/page.js");
  assert.ok(!/\beval\s*\(/.test(js) && !/new Function/.test(js), "no eval/Function");
  assert.ok(!/\bdocument\.write/.test(js));
});
