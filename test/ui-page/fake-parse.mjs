/**
 * HTML tokenizer/parser for the fake DOM (`./fake-dom.mjs`): parses the well-formed
 * HTML the page template emits into a FakeDocument tree. Handles void elements,
 * self-closing tags, double-quoted attributes and the five entities esc() emits.
 */

import { FakeDocument, FakeElement, queryAll } from "./fake-dom.mjs";

/** @type {Record<string, string>} entities produced by the template's esc() */
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };

/**
 * Decode the five entities esc() emits.
 *
 * @param {string} s
 * @returns {string}
 */
function decode(s) {
  return s.replace(/&(amp|lt|gt|quot|#39);/g, (m, name) => ENTITIES[name] ?? m);
}

const VOID = new Set(["meta", "link", "input", "img", "br", "hr", "source", "path"]);
const TOKEN_RE =
  /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([a-z0-9-]+)\s*>|<([a-z0-9-]+)((?:\s+[a-z0-9-]+(?:\s*=\s*"[^"]*")?)*)\s*(\/?)>|([^<]+)/gi;
const ATTR_RE = /([a-z0-9-]+)(?:\s*=\s*"([^"]*)")?/gi;

/**
 * @param {FakeElement} el
 * @param {string} k
 * @returns {string}
 */
function attrOf(el, k) {
  const v = el.attrs.get(k);
  return v === undefined ? "" : v;
}

/**
 * Apply the well-known attributes as element properties.
 *
 * @param {FakeElement} el
 */
function applyAttrs(el) {
  if (el.attrs.has("hidden")) el.hidden = true;
  if (el.attrs.has("checked")) el.checked = true;
  if (el.attrs.has("value")) el.value = attrOf(el, "value");
  if (el.attrs.has("type")) el.type = attrOf(el, "type");
  if (el.attrs.has("placeholder")) el.placeholder = attrOf(el, "placeholder");
  if (el.attrs.has("autocomplete")) el.autocomplete = attrOf(el, "autocomplete");
  if (el.attrs.has("href")) el.href = attrOf(el, "href");
  if (el.attrs.has("src")) el.src = attrOf(el, "src");
  if (el.attrs.has("alt")) el.alt = attrOf(el, "alt");
}

/**
 * @param {FakeElement[]} stack
 * @param {string} tag
 */
function closeTag(stack, tag) {
  while (stack.length > 1 && stack[stack.length - 1].tagName !== tag.toUpperCase()) stack.pop();
  if (stack.length > 1) stack.pop();
}

/**
 * @param {FakeElement[]} stack
 * @param {string} tag
 * @param {string} attrText
 * @param {boolean} selfClose
 * @returns {FakeElement}
 */
function openTag(stack, tag, attrText, selfClose) {
  const el = new FakeElement(tag.toLowerCase());
  ATTR_RE.lastIndex = 0;
  let a;
  while ((a = ATTR_RE.exec(attrText)) !== null) el.attrs.set(a[1], decode(a[2] ?? ""));
  applyAttrs(el);
  stack[stack.length - 1].appendChild(el);
  if (!VOID.has(tag.toLowerCase()) && !selfClose) stack.push(el);
  return el;
}

/**
 * Parse the well-formed HTML the template emits into a FakeDocument.
 *
 * @param {string} html
 * @returns {FakeDocument}
 */
export function parseHtml(html) {
  const root = new FakeElement("#root");
  /** @type {FakeElement[]} */
  const stack = [root];
  TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = TOKEN_RE.exec(html)) !== null) {
    if (m[1]) closeTag(stack, m[1]);
    else if (m[2]) openTag(stack, m[2], m[3] || "", m[4] === "/");
    else if (m[5] !== undefined && (m[5].trim() !== "" || m[5] === " ")) {
      stack[stack.length - 1].appendChild({ nodeType: 3, textContent: decode(m[5]) });
    }
  }
  const htmlEl = queryAll(root, "html")[0];
  const body = queryAll(root, "body")[0];
  if (!htmlEl || !body) throw new Error("parsed HTML lacks <html>/<body>");
  return new FakeDocument(root, body, htmlEl);
}
