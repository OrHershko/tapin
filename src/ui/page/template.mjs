/**
 * HTML template for the phone page (PLAN §5.7 `page` module, ported from the legacy
 * in-gate page).
 *
 * Invariants this module protects:
 * - The document works under the UI server CSP (`default-src 'none'; script-src 'self';
 *   style-src 'self'; img-src 'self' data: blob:; connect-src 'self'`): exactly one external
 *   script (`/assets/page.js`), one external stylesheet (`/assets/page.css`), no inline
 *   script/style/handler anywhere, no external URLs, icons as same-document SVG symbols.
 * - Every server-supplied value (site ids, site labels, nonce, doneRedirect, locale
 *   strings) passes through `esc()`; the client renders all dynamic text with
 *   `textContent` only, so a malicious label can never become markup.
 * - `doneRedirect` is re-validated at render time with the same `safeRedirect` the `/finish`
 *   route uses; an unsafe value is omitted from the document entirely (defence in depth).
 * - Every user-visible string comes from the locale dictionary: static elements carry
 *   `data-i18n` keys with the localized text already rendered (works without JS), the
 *   client re-applies the same dictionary embedded in `<div id="l">` and uses `t(key)`
 *   for dynamic messages.
 * - Output is deterministic for fixed inputs (no timestamps, no randomness).
 */

import { safeRedirect } from "../redirect.mjs";

/**
 * Input of {@link renderTemplate}.
 *
 * @typedef {object} TemplateInput
 * @property {"en" | "he"} localeId resolved locale
 * @property {Record<string, string>} dict locale strings (also embedded for the client)
 * @property {Record<string, string>} siteLabels site id -> visible label
 * @property {string | null} doneRedirect optional URL the client navigates to after Done
 * @property {string} nonce per-request nonce from the UI server
 */

/** Characters that must never appear raw in HTML text or attribute values. */
/** @type {Record<string, string>} */
const ESC_MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/**
 * Escape a string for HTML text and double-quoted attribute contexts.
 *
 * @param {unknown} s
 * @returns {string}
 */
export function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ESC_MAP[c]);
}

/* Phosphor (regular, MIT license) glyphs scan-smiley / check / caret, paths unmodified. */
const ICON_FACE =
  "M224,40V76a8,8,0,0,1-16,0V48H180a8,8,0,0,1,0-16h36A8,8,0,0,1,224,40Zm-8,132a8,8,0,0,0-8,8v28H180a8,8,0,0,0,0,16h36a8,8,0,0,0,8-8V180A8,8,0,0,0,216,172ZM76,208H48V180a8,8,0,0,0-16,0v36a8,8,0,0,0,8,8H76a8,8,0,0,0,0-16ZM40,84a8,8,0,0,0,8-8V48H76a8,8,0,0,0,0-16H40a8,8,0,0,0-8,8V76A8,8,0,0,0,40,84Zm88,116a72,72,0,1,1,72-72A72.08,72.08,0,0,1,128,200Zm56-72a56,56,0,1,0-56,56A56.06,56.06,0,0,0,184,128Zm-68-12a12,12,0,1,0-12,12A12,12,0,0,0,116,116Zm36-12a12,12,0,1,0,12,12A12,12,0,0,0,152,104Zm-5.29,42c-3.81,3.37-12,6-18.71,6s-14.9-2.63-18.71-6a8,8,0,1,0-10.58,12c7.83,6.91,20.35,10,29.29,10s21.46-3.09,29.29-10a8,8,0,1,0-10.58-12Z";
const ICON_CHECK =
  "M229.66,77.66l-128,128a8,8,0,0,1-11.32,0l-56-56a8,8,0,0,1,11.32-11.32L96,188.69,218.34,66.34a8,8,0,0,1,11.32,11.32Z";
const ICON_CARET =
  "M213.66,101.66l-80,80a8,8,0,0,1-11.32,0l-80-80A8,8,0,0,1,53.66,90.34L128,164.69l74.34-74.35a8,8,0,0,1,11.32,11.32Z";

/**
 * Reference one icon symbol.
 *
 * @param {string} name symbol id without the `i-` prefix
 * @returns {string} inline `<svg><use></use></svg>`
 */
function icon(name) {
  return (
    `<svg class="ic" fill="currentColor" stroke="currentColor" ` +
    `aria-hidden="true" focusable="false"><use href="#i-${name}"></use></svg>`
  );
}

/**
 * The hidden SVG symbol sheet and the embedded locale dictionary.
 *
 * @param {TemplateInput} in_
 * @returns {string}
 */
function symbolsAndDict(in_) {
  return (
    `<svg class="icons" aria-hidden="true" focusable="false">` +
    `<symbol id="i-face" viewBox="0 0 256 256"><path d="${ICON_FACE}"/></symbol>` +
    `<symbol id="i-check" viewBox="0 0 256 256"><path d="${ICON_CHECK}"/></symbol>` +
    `<symbol id="i-caret" viewBox="0 0 256 256"><path d="${ICON_CARET}"/></symbol>` +
    `</svg>\n` +
    `<div id="l" hidden>${esc(JSON.stringify(in_.dict))}</div>\n`
  );
}

/**
 * One checkbox row per site inside the collapsed sites list.
 *
 * @param {Record<string, string>} siteLabels
 * @returns {string}
 */
function siteRows(siteLabels) {
  return Object.entries(siteLabels)
    .map(
      ([id, label]) =>
        `<label class="row"><input type="checkbox" value="${esc(id)}" checked>` +
        `<span class="nm">${esc(label)}</span>` +
        `<span class="tick">${icon("check")}</span></label>`,
    )
    .join("\n");
}

/**
 * The locked gate view (unlock / enroll / passkey controls).
 *
 * @param {TemplateInput} in_
 * @returns {string}
 */
function gateSection(in_) {
  const t = in_.dict;
  return `<div id="gate" class="gate" hidden><div class="col">
<header><p class="host" id="host"></p><h2 id="gh" data-i18n="gate.titleLoading">${esc(t["gate.titleLoading"])}</h2><p class="sub" id="gsub"></p></header>
<div id="en" hidden><p data-i18n="enroll.help">${esc(t["enroll.help"])}</p>
<code id="sec"></code><div><button id="cp" type="button" data-i18n="enroll.copy">${esc(t["enroll.copy"])}</button> <a id="uri" href="#">${esc(t["enroll.link"])}</a></div></div>
<div id="gs" hidden><details class="sd"><summary><span data-i18n="sites.title">${esc(t["sites.title"])}</span><span class="cnt" id="gcnt"></span><span class="car">${icon("caret")}</span></summary><div class="rows">
${siteRows(in_.siteLabels)}
</div></details></div>
<div class="act">
<button class="pri big" id="pk" type="button" hidden>${icon("face")}<span data-i18n="gate.passkey">${esc(t["gate.passkey"])}</span></button>
<details id="fb" class="nosum"><summary data-i18n="gate.fallback">${esc(t["gate.fallback"])}</summary><div class="fbb">
<div class="fld"><label for="gc" data-i18n="gate.codeLabel">${esc(t["gate.codeLabel"])}</label><input id="gc" inputmode="numeric" autocomplete="one-time-code" maxlength="6"></div>
<div class="fld"><label for="gp" data-i18n="gate.passLabel">${esc(t["gate.passLabel"])}</label><input id="gp" type="password" autocomplete="current-password" autocapitalize="off" autocorrect="off" spellcheck="false"></div>
<div class="fld" id="gp2w" hidden><label for="gp2" data-i18n="gate.passAgain">${esc(t["gate.passAgain"])}</label><input id="gp2" type="password" autocomplete="new-password" autocapitalize="off" autocorrect="off" spellcheck="false"></div>
<button id="pka" type="button" hidden data-i18n="gate.passkeyAdd">${esc(t["gate.passkeyAdd"])}</button>
<button class="pri" id="gb" type="button" data-i18n="gate.submitLoading">${esc(t["gate.submitLoading"])}</button>
<button id="pkr" type="button" hidden data-i18n="gate.passkeyRemove">${esc(t["gate.passkeyRemove"])}</button>
</div></details>
<div id="gm" role="status" aria-live="polite"></div>
</div>
</div></div>`;
}

/**
 * The unlocked streamed-browser view (tap / scroll / type / back / done controls).
 *
 * @param {TemplateInput} in_
 * @returns {string}
 */
function appSection(in_) {
  const t = in_.dict;
  /**
   * @param {string} a action name
   * @param {string} key i18n key
   * @param {string} [cls] extra class
   * @returns {string}
   */
  const act = (a, key, cls = "") =>
    `<button type="button" data-act="${a}"${cls ? ` class="${cls}"` : ""} data-i18n="${key}">${esc(t[key])}</button>`;
  return `<div id="app" hidden>
<div class="bar top"><span id="sb"></span>
${act("back", "bar.back")}${act("up", "bar.up")}${act("down", "bar.down")}${act("tab", "bar.tab")}${act("enter", "bar.enter")}${act("del", "bar.del")}</div>
<div id="st" role="status" aria-live="polite"></div>
<div id="wrap"><img id="f" alt="${esc(t["app.imgAlt"])}" data-i18n-alt="app.imgAlt"><svg id="dots" class="dots" aria-hidden="true"></svg></div>
<div class="in"><input id="t" type="password" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="${esc(t["input.placeholder"])}" data-i18n-ph="input.placeholder">
${act("send", "bar.send", "pri")}${act("sendEnter", "bar.sendEnter")}</div>
<div class="bar bot">${act("showHide", "bar.showHide")}${act("done", "bar.done", "ok")}${act("manual", "bar.manual")}${act("lock", "bar.lock")}</div>
</div>`;
}

/**
 * The post-Done view.
 *
 * @param {TemplateInput} in_
 * @returns {string}
 */
function finSection(in_) {
  const t = in_.dict;
  return `<div id="fin" class="gate" hidden><div class="col"><header><h2 data-i18n="fin.title">${esc(t["fin.title"])}</h2><p class="sub" id="finp"></p></header>
<div class="act"><button class="pri" id="finBack" type="button" data-i18n="fin.back">${esc(t["fin.back"])}</button><button class="quiet" id="finLock" type="button" data-i18n="bar.lock">${esc(t["bar.lock"])}</button></div></div></div>`;
}

/**
 * Render the full HTML document.
 *
 * @param {TemplateInput} in_
 * @returns {string} complete `<!doctype html>` document
 */
export function renderTemplate(in_) {
  const dir = in_.localeId === "he" ? "rtl" : "ltr";
  const doneRedirect = safeRedirect(in_.doneRedirect);
  const attrs =
    `lang="${in_.localeId}" dir="${dir}"` +
    (in_.nonce ? ` data-nonce="${esc(in_.nonce)}"` : "") +
    (doneRedirect ? ` data-done-redirect="${esc(doneRedirect)}"` : "");
  return `<!doctype html>
<html ${attrs}>
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="dark">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<title data-i18n="doc.title">${esc(in_.dict["doc.title"])}</title>
<link rel="stylesheet" href="/assets/page.css">
</head>
<body>
${symbolsAndDict(in_)}${gateSection(in_)}
${appSection(in_)}
${finSection(in_)}
<script src="/assets/page.js"></script>
</body>
</html>`;
}
