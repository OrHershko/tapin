# Browser engines

`tapin` has one default browser engine and one alternative. Gate code never names a
site or a browser binary: it builds a `GuardPolicy` and asks an engine to `launch` a
session.

| engine     | family                         | default | guard installation                                                                            |
| ---------- | ------------------------------ | ------- | --------------------------------------------------------------------------------------------- |
| `camoufox` | pinned Camoufox (Firefox)      | yes     | PAC data URL for every request + Playwright route for frames + `framenavigated` outcome guard |
| `chromium` | Playwright Chromium            | no      | Playwright route + CDP `Fetch` for redirect hops on the page and every iframe target          |
| `fake`     | in-memory deterministic engine | tests   | the same `evaluateNavigation` rule, in JavaScript                                             |

The engine name comes from the `engine` config value (`camoufox` by default) and can be
overridden with `--engine` on the CLI. `listEngines()` returns the two real engines;
`createEngine(name, deps)` builds one from injected modules, and `loadEngine(name)` imports
them lazily. `deps` contains the already-installed `camoufox-js` and `playwright-core`
modules, so importing an engine adapter never imports or launches a browser. `FakeEngine`
is exported for gate tests only.

`camoufox-js` is an optional dependency (its `better-sqlite3` dependency ships prebuilt
binaries; the lock records `"gypfile": false` so `npm ci` does not try a source build). When
an install skips optional dependencies, `loadEngine("camoufox")` throws a `ConfigError`
naming `camoufox-js`; install with `npm install` / `npm ci --ignore-scripts` to get the
prebuilt binary, or run `--engine chromium`.

## Interface

PLAN §5.3 is the binding shape; the JSDoc typedefs live in
`src/gate/engine/types.mjs`. A session exposes:

- navigation: `goto`, `back`, `currentUrl`;
- observation: `screenshot` (JPEG), `text`, `cookies`, `storageState`;
- human input: `click`, `type`, `press`, `scroll`;
- capture: `onRequest`, which emits the URL without its query values, query-parameter
  names, request header names and JSON body keys only;
- lifecycle: `close`, which is idempotent and must leave no browser process behind.

`launch({ profileDir | storageState, fingerprint, guard })` installs the guard before
the first page exists. Engines close popups, block service workers, and never pass
`--no-sandbox`; Chromium runs with `chromiumSandbox: true` and Playwright's pipe
transport (no debugging port).

## Stable device identity

A browser profile is more than cookies. Camoufox also has a generated device
fingerprint (user agent, screen, fonts, and similar stable properties). If that object
changes on every run, a site sees a different device each time and may ask the owner to
sign in again. `tapin` therefore treats the fingerprint as part of the encrypted
profile:

1. The vault stores the fingerprint object next to the profile's cookies and origin
   localStorage.
2. At unlock the engine receives the stored object, launches with a clone of it, and
   returns `session.fingerprint` — the object actually used.
3. The gate writes that returned object back into the profile on save. The next run
   starts with the same device identity, so the saved session keeps working.

On the first run there is nothing stored. If the caller injected
`generateFingerprint` (from `camoufox-js`), the engine generates one, uses it and returns
it for persistence. Without a generator, Camoufox generates a random one that this
layer cannot read back; `session.fingerprint` is `null` and the next run will look like
a new device.

This is **session continuity**: one profile is meant to look like the same device
across runs. It is not a promise about how any particular site classifies a browser,
and it must not be described or used as a way to avoid a site's controls. No engine
code rotates fingerprints, solves challenges, or patches browser behaviour.

## Navigation guard

`createGuardPolicy` compiles the selected sites' host regexes, their SSO hosts and the
site-family patterns once. The guard is pure and decides in three kinds:

- `evaluateNavigation` — main-frame document navigations:
  - HTTPS only; no userinfo; no IP literal in any spelling (dotted, decimal, hexadecimal,
    octal, shortened, bracketed IPv6);
  - no `localhost`, `*.localhost`, `*.local`, `*.internal`, `*.ts.net`,
    `*.trycloudflare.com`, single-label names or known rebinding helpers;
  - every resolved address must be public: RFC1918, loopback, link-local (including the
    metadata address), CGNAT, ULA, link-local IPv6, `::1`, multicast, documentation
    ranges, Teredo (`2001::/32`) and IPv4-mapped/NAT64/6to4 forms with a private embedded
    address are refused;
  - the main frame may only visit the selected sites' hosts plus their SSO hosts.
- `evaluateFrameDocument` — IFRAME documents (the engine reports the request as a document
  navigation in a non-main frame). Conservative reading of PLAN I4: an iframe document must
  be `https:` to a public host — plain `http:` is denied even to public hosts. The iframe
  host is deliberately NOT restricted to the selected sites (SSO widgets legitimately
  live on other public hosts); the public-host rule above is what I4 promises for iframes.
  Local, non-network documents keep exactly the distinction the subresource rule already
  made: `about:blank` (the same-origin blank document; other `about:` URLs are denied),
  `data:` (no network destination), and `blob:` only when the https origin embedded in the
  blob URL itself is a public host — a blob URL is same-origin with its creator by
  construction, so the embedded origin is checked rather than inventing a new engine signal.
- `evaluateRequest` — subresources, unchanged from the legacy guard: the same host rules,
  plain HTTP allowed to public hosts, plus `data:`/`blob:` URLs. The main-frame allowlist is
  not applied to subresources, because sites legitimately load assets from third-party
  public hosts.

Site-file patterns (`hosts`, `family`, `ssoHosts`) are compiled once by
`src/sites/schema.mjs`. They must be anchored (`^`/`$`), at most 200 characters, and may
not match `localhost` or an IP literal. Lookahead/lookbehind and backreferences are
rejected in the source text (escaped characters and character classes are skipped, so a
literal `\(?=` or `[(?=]` is fine). Each compiled pattern is also run inside `node:vm`
with a 50 ms timeout against a fixed set of 253-character adversarial hostnames; a
pattern that does not finish is rejected as catastrophic-backtracking-prone.

`evaluateRequest` applies the same host rules to subresources, but permits plain HTTP
subresources (public hosts only) and `data:`/`blob:` URLs, matching the legacy guard.
The main-frame allowlist is not applied to subresources, because sites legitimately
load assets and captcha frames from third-party public hosts. Plain-HTTP **iframe
documents** are NOT allowed any more: only subresources keep the http rule
(`evaluateFrameDocument` denies `http:` documents).

Engine-specific enforcement:

- **Camoufox** gets the PAC through `network.proxy.autoconfig_url`. Firefox evaluates it
  for every request including each redirect hop; private or unresolvable targets go to
  the dead proxy `127.0.0.1:9`. `network.proxy.failover_direct` is set to `false` (and
  `network.proxy.failover_timeout` to `0`) so Firefox cannot mark that dead proxy down and
  send later requests DIRECT around the PAC. IPv6 answers are classified by hand because
  `isInNet` is IPv4-only. A Playwright route additionally decides what the PAC cannot see
  (it has no frame context): the main-frame allowlist, the iframe-document rule and the
  subresource rules. Playwright calls a route handler only for the FIRST url of a redirect
  chain, so the engine also attaches a `framenavigated` outcome guard that re-evaluates the
  FINAL url of every frame (main frame: the allowlist; child frame: the iframe rule) and,
  on a violation, navigates the frame back to the last allowed page (`about:blank` for a
  child frame or a repeated violation). The route stays the first line; the outcome handler
  never awaits a Playwright command inside the event.
- **Chromium** gets a context route for the first request of every frame and all
  subresources, plus a CDP `Fetch` handler for redirect hops (in `src/gate/engine/cdp.mjs`).
  The route and the paused-request handler classify each request as main-frame / iframe
  document / subresource (`Document` with a non-main `frameId` is an iframe document). The main
  frame id is read once at startup; the paused-request handler never awaits another CDP
  round-trip before continuing or failing the request. Names are resolved before a request
  is allowed, and an unresolvable name fails closed. Cross-site iframes run as separate
  targets, so the engine also enables `Fetch` on each frame's own session
  (`context.newCDPSession(frame)`; same-process frames throw there and stay covered by the
  page session) on every `frameattached`/`framenavigated`, and decides every `Document` in a
  child target with the iframe rule.
- **FakeEngine** calls `evaluateNavigation` in `goto`, so gate tests cannot exercise a
  fake that is more permissive than the real guard. Scripted requests are passed through
  the real `toRequestInfo` helper, so tests also see the same query stripping and
  names-only request metadata as the browsers.

## Adding an engine

1. Create `src/gate/engine/<name>.mjs`. Take the injected modules through
   `EngineDeps`; do not import a browser at module top level.
2. Return an object `{ name, launch(options) }`. `launch` must install the guard before
   the first navigation, close popups, block service workers, implement every
   `Session` method, and make `close()` idempotent.
3. If the engine has a persistent fingerprint, return the object actually used as
   `session.fingerprint`; otherwise return `null`.
4. Add the name to `listEngines()` and the factory map in `index.mjs`.
5. Add adapter tests with fake browser modules (see `test/gate/fake-playwright.mjs`)
   and, if the browser supports it, a case in `test/e2e/engine.e2e.mjs`.
6. Update this file and the engine table.

Never hard-wire an engine into gate logic, and never add a flag that disables the
sandbox or the guard.

## What is not protected

- **DNS rebinding window.** The guard resolves a name, decides, and then the browser
  resolves it again when it connects. A hostile authoritative DNS server can answer
  with a public address to the guard and a private one to the connection. The PAC
  moves the second lookup into the browser process, which narrows but does not remove
  the race. IP literals, local suffixes and explicit host allowlists are the primary
  defences; this layer does not pin DNS answers.
- **WebSockets and browser-internal connections.** PAC and CDP coverage depends on the
  browser version. Treat a WebSocket as untrusted even when its initial URL looked
  public.
- **Redirect hops inside cross-process iframes (Chromium).** The engine enables `Fetch` on
  every out-of-process iframe's own CDP target, so hops inside a cross-site iframe are
  checked by code — but no Chromium binary was installed in the review environment, so this
  specific path is verified by unit tests only, not against a real browser. In Camoufox the
  `framenavigated` outcome guard covers the same case and IS covered by the real-browser
  e2e (`test/e2e/engine.e2e.mjs`).
- **Plain HTTP subresources.** They are allowed to public hosts by design; mixed-content
  blocking is the browser's job, not the guard's. Plain-HTTP iframe _documents_ are denied
  by `evaluateFrameDocument`; this carve-out applies to subresources only.
- **Same-origin page JavaScript.** Once a selected site is loaded, its own JavaScript
  can do what that origin is allowed to do. The guard limits destinations, not the
  behaviour of an allowed page.
- **Same-OS-user processes.** Another process running as the same operating-system user
  can drive loopback ports or read the vault directory; that is outside the threat
  model (see `docs/threat-model.md`).
