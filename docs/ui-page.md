# Phone page (`src/ui/page/`)

The phone page is the owner-facing HTML document served by the UI server
(`src/ui/*.mjs`, a different task) at `GET /` for a paired session. This module owns
only the page itself; the server dynamic-imports it as the `page` dependency
(PLAN §5.7):

```js
import { assets, renderPage } from "./page/index.mjs";

const html = renderPage({ locale, siteLabels, doneRedirect, nonce }); // full HTML document
// assets: Map<"/assets/page.js" | "/assets/page.css", { type, body }>
```

- `renderPage({ locale, siteLabels, doneRedirect, nonce }) -> string` — deterministic full
  HTML document. `locale` resolves `he*` to Hebrew (`dir="rtl"`), everything else falls
  back to `en`. `siteLabels` maps site ids to visible labels and is HTML-escaped.
  `doneRedirect` (optional) is re-validated with the server's `safeRedirect` allow-list at
  render time, embedded escaped and opened by the client after Done; an unsafe value is omitted
  from the document entirely.
  `nonce` is embedded escaped; it is the only per-request variation in the output.
- `assets` — the two static files, read once at module load:
  `/assets/page.js` (`text/javascript; charset=utf-8`) and `/assets/page.css`
  (`text/css; charset=utf-8`).

## File map

| file                               | role                                                                                          |
| ---------------------------------- | --------------------------------------------------------------------------------------------- |
| `src/ui/page/index.mjs`            | contract: `renderPage` + `assets`; locale loading/validation                                  |
| `src/ui/page/template.mjs`         | HTML assembly, `esc()`, inline SVG icon symbols                                               |
| `src/ui/page/assets.mjs`           | reads and exports the two client files as the asset map                                       |
| `src/ui/page/client/page.js`       | the client script (plain browser JS, ES2020, no build step)                                   |
| `src/ui/page/client/page.css`      | the stylesheet (dark, flat, one radius, iOS-style)                                            |
| `src/ui/page/locales/{en,he}.json` | every user-visible string                                                                     |
| `test/ui-page/*`                   | render/locale/client tests + the fake DOM (`fake-dom.mjs`, `fake-parse.mjs`, `fake-boot.mjs`) |
| `scripts/page-shots.mjs`           | serves the page with a stub backend for visual testing (see below)                            |

## Structure

One document, three views toggled by the client script:

- `#gate` — locked view: host line, title, subtitle, the enroll block (`#en`), the
  grouped site list inside a collapsed `<details class="sd">` with a live count
  (`#gcnt`), one accent-filled primary passkey button (`#pk`), a `<details id="fb">`
  fallback with code + passphrase fields (`#gc`, `#gp`, `#gp2`), the submit button
  (`#gb`), passkey add/remove buttons (`#pka`, `#pkr`) and the `aria-live` message
  region `#gm`.
- `#app` — streamed-browser view: one toolbar row (`.bar.top`, glyph over a visible label)
  with the site buttons and back / up / down / Tab / Enter / Delete, the `aria-live`
  status line `#st`, the frame `#wrap > img#f` with a tap marker overlay `#dots`, the type
  row (`.in`: the text box with an eye inside it for show/hide, Send, Send + Enter) and the
  bottom bar with Done, manual-login and Lock (`data-act` buttons). With the keyboard up
  (`body.kb`) the toolbar stays (back and delete are what the keyboard needs); the status
  line and the bottom bar go.
- `#fin` — post-Done view ("Saved", back to browser / lock).

Icons are same-document SVG `<symbol>`s (`i-face` scan-smiley, `i-check`, `i-caret`, the
toolbar keys `i-arrow-*`, `i-backspace`, `i-eye`, `i-eye-slash` — Phosphor glyphs, MIT) referenced with `<use href="#i-…">`, so the CSP
needs no `img-src` exception for them.

## CSP and client-script rules

The server sends `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'
data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`.
Therefore the page has exactly one `<script src="/assets/page.js">` and one
`<link rel="stylesheet" href="/assets/page.css">` and **no** inline script/style,
`style=`/`on*=` attributes, external URLs, `eval`/`Function`, or `innerHTML`. The client
script additionally:

- renders all dynamic text with `textContent` only (server data — host, title, site
  labels, error names — can never become markup; tested with XSS payloads);
- sets no inline style except one CSSOM property: `img#f.style.transform`, the drag offset
  of the picture while a finger scrolls it (the page answers after a round trip plus a
  screenshot, so the picture is dragged under the finger at once and put back when a frame
  requested after the scroll has arrived). CSP `style-src` governs `style=` attributes and
  `<style>` blocks, not CSSOM writes (the test DOM throws on any other property). The keyboard
  zoom uses `wrap.scrollTop`, tap markers are SVG circles positioned by attributes, view
  changes are classes (`body.kb`);
- keeps focus in the text box on a mouse press on the picture (`mousedown` is default-
  prevented), otherwise the keyboard layout drops between press and click and the click lands
  on a different layout than the one aimed at;
- sends at most one scroll at a time (the distance accumulates while the gate answers), with
  the finger position as the scroll pointer, and lets a fast flick coast a screen at most;
- reaches `fetch`/`setTimeout`/`setInterval`/`navigator`/`crypto`/`URL` through
  `document.defaultView`, which keeps the file lint-clean under the repo's Node-oriented
  ESLint config (`/* global document, location */` + `/// <reference lib="dom" />` for
  `tsc --checkJs`) and lets the tests install fakes on `globalThis`.

All requests are same-origin with the exact JSON shapes of `docs/api.md` §3:
`GET mode|status|enroll|frame` (frame size in `x-vw`/`x-vh`), `POST tap {x,y}`,
`type {text,enter}`, `key {key}`, `scroll {dy}`, `goto {site}`, `back {}`, `done {}`,
`login {}`, `lock {}`, `unlock {code,passphrase,sites}`, `enroll {code,passphrase,passphrase2}`,
`passkey-add {code,passphrase,credentialId,prfOutput,prfSalt,rpId}`,
`passkey-unlock {prfOutput,sites,counter}`, `passkey-remove {code,passphrase}`.

## i18n

Every user-visible string lives in `locales/en.json` (default) or `locales/he.json`.
Static elements carry `data-i18n="key"` (plus `data-i18n-ph` for placeholders and
`data-i18n-alt` for alt text) with the localized text already rendered, so the page works
without JS; the full dictionary is also embedded in `<div id="l" hidden>` and the client
re-applies it and uses `t(key, params)` (`{placeholder}` substitution) for dynamic
messages. Hebrew exists only in `locales/he.json`; `he` renders `lang="he" dir="rtl"`.

To add a locale: copy `en.json` to `locales/<id>.json`, translate every value, add the id
to the `LOCALES` map in `index.mjs` (and the `resolveLocale` mapping if it is not the
`xx` prefix convention), then add the id to the structure test. `test/ui-page/locales.test.mjs`
enforces: en/he key parity, no unused keys, every `data-i18n`/`t()` key exists, and no
Hebrew outside `he.json`.

## Accessibility and touch

44pt minimum targets (`min-height: 44px` on every button/input/summary, 52px on gate
rows), visible `:focus-visible` outlines, `role="status" aria-live="polite"` on `#st`
and `#gm`, `<label for>` bound inputs, `autocomplete="one-time-code"` on the code field
and `current-password`/`new-password` on the passphrase, `inputmode="numeric"`,
`viewport-fit=cover` + safe-area insets, pressed-state feedback via CSS only in
`prefers-reduced-motion: no-preference` (60 ms), no gradients/glow/logo/emoji.

## Tests

- `node --test "test/**/*.test.mjs"` (part of `npm run check`) covers:
  - rendering: contract, CSP-safe markup (one external script/stylesheet, no inline
    anything, no external URLs), icon symbols, escaping of site labels/nonce/doneRedirect
    (XSS payloads), determinism, `he` → `dir="rtl"`, locale fallback, structure, gzip
    budget (HTML+JS+CSS < 30 KB), and `vm.Script` parsing of every served JS asset;
  - locales: key parity, usage coverage, Hebrew confinement, no app-specific wording;
  - client behaviour: `test/ui-page/fake-dom.mjs` (+ `fake-parse.mjs`, `fake-boot.mjs`)
    is a minimal fake DOM with an HTML parser and fake fetch; the served `page.js` is
    imported fresh per test (cache-busted) and driven through the main flows — gate
    shown while locked, enroll + unlock request body shapes, passkey buttons only when
    `navigator.credentials` exists, `passkey-unlock` body shape, tap/type/scroll/key/
    back/goto/done requests, `body.kb` toggling, done + `doneRedirect`, and XSS payloads
    in site labels, status host/title and error messages rendered via `textContent`
    only (the fake DOM throws on any `innerHTML` assignment and on any `el.style` write).
- Coverage: `npm run coverage` (`node --test --experimental-test-coverage`); the client
  script is executed through real dynamic imports, so V8 coverage attributes it to
  `src/ui/page/client/page.js`.

## Visual testing

`scripts/page-shots.mjs` serves the rendered page with a stub backend (same routes and
JSON shapes as the UI server, `docs/api.md` §3) and prints the URL:

```
node scripts/page-shots.mjs 8080                       # gate/unlock view, en
STUB_STATE=unlocked node scripts/page-shots.mjs 8080   # streamed-browser view
STUB_LOCALE=he node scripts/page-shots.mjs 8080        # Hebrew, dir=rtl
STUB_PASSKEY=1 STUB_STATE=unlocked node scripts/page-shots.mjs 8080
```

Open the printed URL on a phone (or a phone-sized browser window) and take screenshots
from the controller's machine — this script does not take screenshots itself.
