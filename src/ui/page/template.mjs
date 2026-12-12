/**
 * HTML template for the phone page (PLAN §5.7 `page` module).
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

/* Phosphor (regular, MIT license) toolbar glyphs, paths unmodified. */
const ICONS_BAR = {
  "arrow-left":
    "M224,128a8,8,0,0,1-8,8H59.31l58.35,58.34a8,8,0,0,1-11.32,11.32l-72-72a8,8,0,0,1,0-11.32l72-72a8,8,0,0,1,11.32,11.32L59.31,120H216A8,8,0,0,1,224,128Z",
  "arrow-up":
    "M205.66,117.66a8,8,0,0,1-11.32,0L136,59.31V216a8,8,0,0,1-16,0V59.31L61.66,117.66a8,8,0,0,1-11.32-11.32l72-72a8,8,0,0,1,11.32,0l72,72A8,8,0,0,1,205.66,117.66Z",
  "arrow-down":
    "M205.66,149.66l-72,72a8,8,0,0,1-11.32,0l-72-72a8,8,0,0,1,11.32-11.32L120,196.69V40a8,8,0,0,1,16,0V196.69l58.34-58.35a8,8,0,0,1,11.32,11.32Z",
  "arrow-line-right":
    "M189.66,122.34a8,8,0,0,1,0,11.32l-72,72a8,8,0,0,1-11.32-11.32L164.69,136H32a8,8,0,0,1,0-16H164.69L106.34,61.66a8,8,0,0,1,11.32-11.32ZM216,32a8,8,0,0,0-8,8V216a8,8,0,0,0,16,0V40A8,8,0,0,0,216,32Z",
  "arrow-elbow-down-left":
    "M200,32V176a8,8,0,0,1-8,8H67.31l34.35,34.34a8,8,0,0,1-11.32,11.32l-48-48a8,8,0,0,1,0-11.32l48-48a8,8,0,0,1,11.32,11.32L67.31,168H184V32a8,8,0,0,1,16,0Z",
  backspace:
    "M216,40H68.53a16.08,16.08,0,0,0-13.72,7.77L9.14,123.88a8,8,0,0,0,0,8.24l45.67,76.11A16.08,16.08,0,0,0,68.53,216H216a16,16,0,0,0,16-16V56A16,16,0,0,0,216,40ZM61.67,204.12,68.53,200h0ZM216,200H68.53l-43.2-72,43.2-72H216ZM106.34,146.34,124.69,128l-18.35-18.34a8,8,0,0,1,11.32-11.32L136,116.69l18.34-18.35a8,8,0,0,1,11.32,11.32L147.31,128l18.35,18.34a8,8,0,0,1-11.32,11.32L136,139.31l-18.34,18.35a8,8,0,0,1-11.32-11.32Z",
  eye: "M247.31,124.76c-.35-.79-8.82-19.58-27.65-38.41C194.57,61.26,162.88,48,128,48S61.43,61.26,36.34,86.35C17.51,105.18,9,124,8.69,124.76a8,8,0,0,0,0,6.5c.35.79,8.82,19.57,27.65,38.4C61.43,194.74,93.12,208,128,208s66.57-13.26,91.66-38.34c18.83-18.83,27.3-37.61,27.65-38.4A8,8,0,0,0,247.31,124.76ZM128,192c-30.78,0-57.67-11.19-79.93-33.25A133.47,133.47,0,0,1,25,128,133.33,133.33,0,0,1,48.07,97.25C70.33,75.19,97.22,64,128,64s57.67,11.19,79.93,33.25A133.46,133.46,0,0,1,231.05,128C223.84,141.46,192.43,192,128,192Zm0-112a48,48,0,1,0,48,48A48.05,48.05,0,0,0,128,80Zm0,80a32,32,0,1,1,32-32A32,32,0,0,1,128,160Z",
  "eye-slash":
    "M53.92,34.62A8,8,0,1,0,42.08,45.38L61.32,66.55C25,88.84,9.38,123.2,8.69,124.76a8,8,0,0,0,0,6.5c.35.79,8.82,19.57,27.65,38.4C61.43,194.74,93.12,208,128,208a127.11,127.11,0,0,0,52.07-10.83l22,24.21a8,8,0,1,0,11.84-10.76Zm47.33,75.84,41.67,45.85a32,32,0,0,1-41.67-45.85ZM128,192c-30.78,0-57.67-11.19-79.93-33.25A133.16,133.16,0,0,1,25,128c4.69-8.79,19.66-33.39,47.35-49.38l18,19.75a48,48,0,0,0,63.66,70l14.73,16.2A112,112,0,0,1,128,192Zm6-95.43a8,8,0,0,1,3-15.72,48.16,48.16,0,0,1,38.77,42.64,8,8,0,0,1-7.22,8.71,6.39,6.39,0,0,1-.75,0,8,8,0,0,1-8-7.26A32.09,32.09,0,0,0,134,96.57Zm113.28,34.69c-.42.94-10.55,23.37-33.36,43.8a8,8,0,1,1-10.67-11.92A132.77,132.77,0,0,0,231.05,128a133.15,133.15,0,0,0-23.12-30.77C185.67,75.19,158.78,64,128,64a118.37,118.37,0,0,0-19.36,1.57A8,8,0,1,1,106,49.79,134,134,0,0,1,128,48c34.88,0,66.57,13.26,91.66,38.35,18.83,18.83,27.3,37.62,27.65,38.41A8,8,0,0,1,247.31,131.26Z",
};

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
    Object.entries(ICONS_BAR)
      .map(([id, d]) => `<symbol id="i-${id}" viewBox="0 0 256 256"><path d="${d}"/></symbol>`)
      .join("") +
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
   * A plain text action button.
   *
   * @param {string} a action name
   * @param {string} key i18n key
   * @param {string} [cls] extra class
   * @returns {string}
   */
  const act = (a, key, cls = "") =>
    `<button type="button" data-act="${a}"${cls ? ` class="${cls}"` : ""} data-i18n="${key}">${esc(t[key])}</button>`;
  /**
   * A toolbar button: glyph over a visible label (the label is the accessible name).
   *
   * @param {string} a action name
   * @param {string} key i18n key
   * @param {string} glyph icon symbol name
   * @param {boolean} [group] starts a new group (a little more space before it)
   * @returns {string}
   */
  const tool = (a, key, glyph, group = false) =>
    `<button type="button" data-act="${a}" class="tb${group ? " g" : ""}">${icon(glyph)}<span data-i18n="${key}">${esc(t[key])}</span></button>`;
  return `<div id="app" hidden>
<div class="bar top" role="toolbar" aria-label="${esc(t["bar.keys"])}" data-i18n-label="bar.keys"><span id="sb"></span>
${tool("back", "bar.back", "arrow-left")}${tool("up", "bar.up", "arrow-up", true)}${tool("down", "bar.down", "arrow-down")}${tool("tab", "bar.tab", "arrow-line-right", true)}${tool("enter", "bar.enter", "arrow-elbow-down-left")}${tool("del", "bar.del", "backspace")}</div>
<div id="st" role="status" aria-live="polite"></div>
<div id="wrap"><img id="f" alt="${esc(t["app.imgAlt"])}" data-i18n-alt="app.imgAlt"><svg id="dots" class="dots" aria-hidden="true"></svg></div>
<div class="in"><div class="pw"><input id="t" type="password" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="${esc(t["input.placeholder"])}" data-i18n-ph="input.placeholder">
<button type="button" class="eye" data-act="showHide" aria-pressed="false" aria-label="${esc(t["bar.showHide"])}" data-i18n-label="bar.showHide">${icon("eye")}${icon("eye-slash")}</button></div>
${act("send", "bar.send", "pri")}${act("sendEnter", "bar.sendEnter")}</div>
<div class="bar bot">${act("done", "bar.done", "ok")}${act("manual", "bar.manual")}${act("lock", "bar.lock")}</div>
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
