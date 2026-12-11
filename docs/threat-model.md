# Threat model — tapin v0.1

This document describes the security properties of `tapin` v0.1 as implemented in this
repository. It is written for a reader who has only the public code and tests. Every mitigation
below names the module and function that implements it and the test that pins it. The ten
highest-impact mitigations were also checked by mutation: removing the code makes the named test
fail. Code references carry no line numbers, because line numbers drift; the file and symbol are
the stable identifier.

The model is deliberately narrow: single user, single machine, self-hosted. It does not claim
that the product is unhackable, and it does not hide the parts that are not defended.

## 1. Scope and assumptions

In scope:

- the three processes started by `tapin start` (supervisor, gate, UI), the browser session they
  drive, and the encrypted vault on disk;
- the HTTP APIs on `127.0.0.1`, the phone page, the pairing flow, the vault gate, the navigation
  guard and the optional `tailscale serve` mapping;
- the v0.1 agent surface: status, screenshots, page text, probe, navigation, close, the
  `agent.input` routes and the opt-in `agent.unsafeCredentialAccess` routes.

Assumptions:

- The owner controls the operating-system account and the machine. The OS, the Node.js runtime,
  the browser binaries, the passkey authenticator and the Tailscale daemon are trusted.
- The owner configures `ui.hosts`, the site files and the tunnel. A deliberate misconfiguration
  can widen exposure; §13 describes the boundary the code still enforces.
- A selected site is trusted to serve its own content. The guard confines where the browser can
  go, not what a site does inside its own origin.
- The agent is a semi-trusted principal: it is trusted with the agent token and with page content
  after Done, but not with the phone role, the pairing key or the vault passphrase.
- Same-OS-user processes are out of scope. They can read files, process memory, the loopback
  ports and the environment; §14 lists the consequences.
- Out of scope: multi-tenant operation, a hosted service, physical access, OS or browser
  compromise, side channels, malicious browser extensions, and a malicious passkey provider.

No telemetry, accounts or network calls exist beyond the sites the owner opens and the optional
Tailscale mapping.

## 2. Assets

| Asset                       | Where it lives                                                              | Why it matters                                                      |
| --------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Vault                       | `<home>/vault/profile.vault`, `totp.enc`, `passkey.enc`, `lockout.json`     | Cookies, localStorage, TOTP secret and lockout state at rest        |
| Session cookies and storage | Browser context during a window; encrypted profile at rest                  | Full logged-in access to the selected sites                         |
| Agent token                 | `<home>/run/agent.token` (0600); gate URL path                              | Bearer credential for every agent route                             |
| Pairing key and link        | `<home>/run/pair_link.txt` (0600); `?k=` on the pair URL                    | Bearer credential that creates the one phone session                |
| Phone session cookie        | Browser cookie `s`; server-side value in the UI process                     | Bearer credential for the screen and phone input routes             |
| Screen stream               | `frame` (phone) and `snap` (agent) JPEGs, in memory                         | Shows whatever the browser shows, including typed credentials       |
| Page text and probe         | `text` and `probe` responses                                                | Page content and form geometry after Done                           |
| Typed credentials           | Keystrokes in the browser, never intentionally stored                       | Must not reach the agent, logs or vault files                       |
| TOTP secret and passphrase  | `totp.enc`; passphrase only in the request and memory during a gate attempt | The fallback unlock factors                                         |
| Passkey PRF and wrapped key | PRF output stays in the authenticator; `wrap` in `passkey.enc`              | Optional unlock factor; `passkey.enc` alone must not open the vault |
| Browser fingerprint         | Encrypted profile; status exposes only an 8-hex hash                        | Stable device identity across runs                                  |
| Phone page                  | UI server responses and static assets                                       | Phishing, XSS and clickjacking surface                              |
| Loopback APIs               | Gate `127.0.0.1:9340`; UI `127.0.0.1:9341`                                  | Anything that can call them can drive or read the browser           |

## 3. Actors

| Actor                            | Holds or knows                                                                   | Goal and boundary                                                                                     |
| -------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Agent                            | Agent token; the pair link it relays; page content after Done                    | Drive the browser; must not unlock, pair, press Done or read before Done                              |
| Phone owner                      | Pair link, TOTP secret, passphrase, passkey, phone session cookie                | Pair, unlock, do the human step, press Done. Trusted                                                  |
| Tailnet or tunnel peer           | Network reachability to the UI server; no pairing key by default                 | Reach the UI; without the key or a paired session it gets only `/open` and refusals                   |
| Malicious site                   | Content on an allowed host, including its own scripts and redirects              | Reach other hosts, the local network or the vault; read its own data                                  |
| Same-OS-user process             | Files, environment, process memory, loopback ports                               | Read or replace everything the owner can. Out of scope                                                |
| Local web page via DNS rebinding | A page in the owner's normal browser that resolves an attacker name to this host | Reach the UI with an allowed `Host`; blocked by the Host allow-list and the session cookie            |
| Compromised phone                | Pair link or an already paired session cookie; possibly the passkey              | See and type in the window, or unlock. The code cannot distinguish a compromised phone from the owner |

## 4. Trust boundaries

```mermaid
flowchart LR
  subgraph owner["Owner side"]
    PHONE["Phone browser<br/>pair link + session cookie"]
    AGENT["Agent client<br/>agent token"]
  end
  subgraph machine["This machine (same OS user)"]
    SUP["Supervisor<br/>tapin start"]
    GATE["Gate<br/>127.0.0.1:9340"]
    UI["UI server<br/>127.0.0.1:9341"]
    VAULT[("Vault dir 0700<br/>profile.vault, totp.enc")]
    BROWSER["Browser session<br/>navigation guard"]
  end
  NET["Tailnet or tunnel<br/>optional"]
  SITE["Selected sites and SSO"]
  PHONE -->|"HTTPS or loopback"| NET
  NET -->|"tailscale serve"| UI
  PHONE -->|"local mode"| UI
  AGENT -->|"agent token"| GATE
  SUP -->|"boot on stdin"| GATE
  SUP -->|"boot on stdin"| UI
  UI -->|"phone token"| GATE
  GATE -->|"read and write"| VAULT
  GATE -->|"drives"| BROWSER
  BROWSER -->|"public HTTPS only"| SITE
```

- **Loopback only.** The gate and UI bind `127.0.0.1`. The only publication is the optional
  foreground `tailscale serve` child. There is no other listener in the code.
- **Two roles, two tokens.** The agent token opens the gate; the phone token is held by the UI
  and used only for the phone route allow-list. The agent never receives the phone token.
- **Vault writes.** The gate owns profile saves; the UI owns enrollment, TOTP counter writes and
  passkey writes. Files are created inside the vault directory with owner-only permissions.
- **Browser boundary.** The engine installs a guard before the first request. The browser can
  reach only public destinations; the main frame is limited to the selected sites and SSO hosts.
- **Supervisor boundary.** Secrets travel from the supervisor to the children in one JSON line on
  the child's stdin, never in argv or the environment.

## 5. Pairing link

Threats: guessing the key, replaying a used link, using a link after the window, racing the owner,
reusing a link from an earlier process, or leaking the key through URLs and logs.

Mitigations:

- One-use by default (`ui.maxPairings` = 1). A successful pairing is counted synchronously before
  the asynchronous gate call, so concurrent requests cannot exceed the limit, and a failed gate
  call rolls the reservation back. The first pairing wins.
  Evidence: code `src/ui/pairing.mjs` `createPairingManager`; test `test/ui/pairing.test.mjs` "pairing: a used link answers 403 and the first pairing wins".
- A wrong key never consumes the one use, and the key is compared in constant time through a
  SHA-256 digest and `timingSafeEqual`.
  Evidence: code `src/ui/session.mjs` `secretsEqual`; test `test/ui/pairing.test.mjs` "pairing: a wrong key never consumes the one use".
- The window is 15 minutes by default and starts when the UI process starts. A lookup never
  extends it.
  Evidence: code `src/ui/pairing.mjs` `reserve`; test `test/ui/pairing.test.mjs` "pairing: the window expires from process start and is not extended".
- Every new pairing re-locks the agent routes and drops the current browser state; an unlock
  that is already in flight is invalidated by the pairing generation counter.
  Evidence: code `src/gate/state.mjs` `markPair`; test `test/gate/state.test.mjs` "pair re-locks and bumps the generation, invalidating an in-flight unlock".
- The gate refuses `pair` after Done or after an unlock, so a second pairing cannot reopen a
  window that the owner has already finished.
  Evidence: code `src/gate/server.mjs` `handlePair`; test `test/gate/gate.test.mjs` "pair and unlock: refusals, cookie restore, status and frame".
- The link file is written atomically with mode 0600 inside a 0700 run directory. The supervisor
  prints only `READY pair_link_file=<path>`, never the link.
  Evidence: code `src/run/links.mjs` `writePairLinkFile`; test `test/run/links.test.mjs` "writePairLinkFile: 0600, atomic, replaces a stale file, returns the path".
- The boot message accepts the pair key only as 24–64 lowercase hex characters; the supervisor
  mints 36 hex (see §7).
  Evidence: code `src/ui/boot.mjs` `validateBoot`; test `test/ui/boot.test.mjs` "boot: tokens must be 24-64 lowercase hex".

Residual risk:

- The pairing link is a bearer credential. Anyone who obtains it before the owner can pair first;
  one-use and the short window limit the damage, they do not prevent the race.
- The agent is expected to relay the link and can read `<home>/run/pair_link.txt` when it runs as
  the same OS user. The product treats the agent as the delivery channel, not as a secret store.
- Browsers may keep the URL in history or hand it to another app. `referrer-policy: no-referrer`
  and one-use reduce the leak; they do not erase history.
- With `ui.maxPairings` greater than 1, a new pairing replaces the previous session cookie. The
  old cookie stops working, but the window is no longer single-use by configuration.

## 6. Phone session

Threats: stealing or replaying the cookie, cross-site request forgery, DNS rebinding, clickjacking,
XSS, request smuggling, oversized bodies and header floods, and route confusion.

Mitigations:

- The session value is 24 random bytes, held only in the UI process and replaced by every pairing.
  Comparison uses a SHA-256 digest and `timingSafeEqual`.
  Evidence: code `src/ui/session.mjs` `createSessionStore`; test `test/ui/pairing.test.mjs` "pairing: maxPairings replaces the previous session".
- The cookie is `HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=14400`.
  Evidence: code `src/ui/session.mjs` `sessionCookie`; test `test/ui/pairing.test.mjs` "pairing: first use sets the hardened cookie and opens the page".
- Every non-root route except `/open` is behind the session check; the test enumerates every
  authenticated GET route and both static assets. `/open` is the only cookie-less route and
  answers only `{open, until}`.
  Evidence: code `src/ui/router.mjs` `createRouter`; test `test/ui/routes.test.mjs` "sessions: every authenticated GET route refuses an absent cookie".
- `/open` never proxies arbitrary routes and never returns page data.
  Evidence: code `src/ui/router.mjs` `openRoute`; test `test/ui/open-finish.test.mjs` "/open: reports only open/until, without a cookie".
- POSTs require an exact `Origin` equal to the request `Host` (`https` always; `http` only in
  local mode) and an `application/json` content type.
  Evidence: code `src/ui/http-helpers.mjs` `postCheckStatus`; test `test/ui/routes.test.mjs` "POSTs: Origin and Content-Type are enforced before the body is read".
- Request bodies are capped at 4096 bytes regardless of `Content-Length` or chunking; over-limit
  requests answer 413 and close the connection.
  Evidence: code `src/ui/http-helpers.mjs` `readBody`; test `test/ui/routes.test.mjs` "POSTs: missing, mismatched and oversized bodies are bounded".
- Request targets must be origin-form, at most 2048 characters, and must not contain encoded
  separators or a backslash. Connection count, header size, header count and timeouts are bounded.
  Evidence: code `src/ui/server.mjs` `parseTarget`; test `test/ui/routes.test.mjs` "allow-list: path traversal and encoding tricks answer 404 without a gate call".
- The server bounds headers and timeouts to resist slowloris and header floods.
  Evidence: code `src/ui/server.mjs` `configureLimits`; test `test/ui/server-limits.test.mjs` "limits: the server is configured for header floods and slowloris".
- Every response carries the same mandatory headers: CSP, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer` and `Cache-Control: no-store`. Caller headers cannot remove them.
  Evidence: code `src/ui/security-headers.mjs` `SECURITY_HEADERS`; test `test/ui/headers.test.mjs` "security headers: present on pairing, page, open and denial responses".
- Static assets are served only from the page module's asset map and only with a session.
  Evidence: code `src/ui/router.mjs` `serveAsset`; test `test/ui/routes.test.mjs` "page: assets are served only from the page map, with a session".
- `/finish` redirects only to a validated `doneRedirect`; dangerous schemes, userinfo and
  over-long targets fall back to a neutral close-the-window page.
  Evidence: code `src/ui/router.mjs` `safeRedirect`; test `test/ui/open-finish.test.mjs` "/finish: a dangerous configured redirect falls back to the neutral page".
- Server-supplied values are HTML-escaped; the page script writes dynamic text with `textContent`
  and the CSP has no inline script or style.
  Evidence: code `src/ui/page/template.mjs` `esc`; test `test/ui-page/render.test.mjs` "server-supplied values are HTML-escaped (XSS payloads in labels, nonce, doneRedirect)".
  Evidence: code `src/ui/page/client/page.js` `textContent`; test `test/ui-page/client-app.test.mjs` "XSS: server data in status/site labels/error text is rendered via textContent only".

Residual risk:

- The session cookie is a bearer token for the whole window. A stolen cookie is enough to see the
  screen and send phone input; the code cannot distinguish the owner from a compromised phone.
- `/open` is unauthenticated. It reveals whether a window is open and when it expires to anyone
  who can reach the allowed Host.
- The Origin check is only as strong as the browser's `Origin` header and the Host allow-list.
  A non-browser client can set both; the pairing key and session cookie remain the real gates.
- CSP allows `data:` and `blob:` images and `'self'` scripts and styles. No external origin is
  allowed, but a browser bug in the allowed sources is outside this model.
- The UI process holds the phone token and the pairing key in memory for its lifetime. Same-OS-user
  processes are out of scope.

## 7. Roles and agent locking

Threats: the agent calling phone routes (`pair`, `unlock`, `unlock-vaultkey`, `done`, `login`),
reading screenshots or text before the owner finishes, route lists drifting apart, token
confusion and timing oracles on the bearer tokens.

Mitigations:

- One declarative route table holds the name, method, role, allowed states, agent-open flag and
  capability flag for every route. The phone set, agent set, locked-OK set, pre-unlock set and
  polling set are derived from that table, not maintained by hand.
  Evidence: code `src/gate/routes.mjs` `ROUTE_SPECS`; test `test/gate/routes.test.mjs` "the route table covers every declared name exactly once and every handler exists".
- Until Done (or a restored session), every agent route except `status` and `close` answers
  `403 {"error":"locked"}`. The decision is made in one function from the route row and the
  wire state.
  Evidence: code `src/gate/routes.mjs` `decideGate`; test `test/gate/routes.test.mjs` "EVERY route x state x role has the exact documented gate outcome".
- While the agent gate is closed, `status` masks `host`, `title`, `taps` and `loggedIn` for the
  agent role (a live tap count can reveal e.g. how many digits were entered on an on-screen
  keypad); the phone role keeps the true values and the JSON shape is unchanged for both roles.
  Evidence: code `src/gate/server.mjs` `handleStatus`; test `test/gate/status.test.mjs` "status hides page host and title from the agent until Done".
  Evidence: code `src/gate/state.mjs` `statusPayload`; test `test/gate/status.test.mjs` "status masks taps and loggedIn for the agent while the agent gate is closed".
- Phone-only routes are absent for the agent role: an agent call to `pair`, `done`, `unlock`,
  `unlock-vaultkey` or `login` is `404 {"error":"route"}`, never a phone action.
  Evidence: code `src/gate/routes.mjs` `roleAllows`; test `test/gate/routes.test.mjs` "unknown routes and the other role's routes are 404 route in every state".
- Done opens the agent routes; `login` re-locks them without closing the browser or moving the
  unlock window; `pair` re-locks and invalidates an in-flight unlock.
  Evidence: code `src/gate/state.mjs` `agentOpen`; test `test/gate/gate.test.mjs` "done saves and opens, login re-locks, done opens again".
- Capability routes are removed from the runtime table when their flag is off, so a disabled
  route answers exactly like an unknown route. `agent.input` defaults to true;
  `agent.unsafeCredentialAccess` defaults to false.
  Evidence: code `src/gate/routes.mjs` `createRouteTable`; test `test/gate/routes.test.mjs` "capability-disabled routes answer exactly like unknown routes".
  Evidence: code `src/config.mjs` `SCHEMA_ROWS`; test `test/config.test.mjs` "defaults match PLAN 5.1 exactly".
- The three roles and tokens are distinct: the supervisor mints 18-byte agent token, 24-byte phone
  token and 18-byte pair key, asserts they differ, and the children accept only 24–64 hex.
  Evidence: code `src/run/tokens.mjs` `assertSecrets`; test `test/run/tokens.test.mjs` "mintSecrets: 18/24/18 bytes -> 36/48/36 hex, all distinct".
- Token comparison is constant-time over padded buffers and always compares both roles before
  choosing one, so an unknown token and a token of the other role do the same work.
  Evidence: code `src/gate/tokens.mjs` `resolveRole`; test `test/gate/tokens.test.mjs` "resolveRole: phone, agent, unknown; both comparisons always run".
- Turning on unsafe credential access logs a loud startup warning; the end-to-end security test
  asserts that the banner is present.
  Evidence: code `src/config.mjs` `securityWarnings`; test `test/gate/security.test.mjs` "a full scripted session leaks no secret into logs, stdout, stderr or the temp dir".

Residual risk:

- `click` can click any element the current page exposes, including a control that submits a
  form. The code does not inspect element semantics; `insert` never presses Enter, but it can
  fill fields. The agent cannot press Done, unlock or pair.
- With `agent.unsafeCredentialAccess` on, the agent can read cookies and storage and replay
  requests for one site. This is deliberate and is not a defence failure; it is a capability
  the owner opts into.
- The agent token is a bearer token in a URL path and in a 0600 file. A same-OS-user process can
  read it; the token entropy protects only against remote guessing.
- The route table protects route roles, not intent. A compromised agent with an open gate can
  still click and type whatever the page allows.

## 8. Navigation guard

Threats: navigating to loopback, LAN, link-local, CGNAT, IP literals, `file:`, `data:`, `about:`,
tunnel names or an unselected public host; DNS answers that change after a check; redirect hops;
iframes and subresources; popups; service workers.

Mitigations:

- Main-frame navigation requires HTTPS, no userinfo, a non-IP host, a host with at least two
  labels, no blocked suffix, and a host in the selected site patterns or SSO hosts.
  Evidence: code `src/gate/guard.mjs` `evaluateNavigation`; test `test/gate/guard.test.mjs` "only HTTPS navigations are accepted".
- IP literals are rejected in every spelling (IPv4, bracketed IPv6, trailing-dot forms).
  Evidence: code `src/gate/guard.mjs` `isIpLiteral`; test `test/gate/guard.test.mjs` "IP literals are refused in every URL spelling".
- Loopback, local, internal, LAN, `home.arpa`, tunnel and DNS-rebinding helper suffixes are
  rejected by exact or parent-domain match.
  Evidence: code `src/gate/guard.mjs` `BLOCKED_HOST_SUFFIXES`; test `test/gate/guard.test.mjs` "loopback, local, internal and tunnel names are refused".
- Single-label hosts are rejected, so search-domain names fail closed.
  Evidence: code `src/gate/guard.mjs` `checkHost`; test `test/gate/guard.test.mjs` "single-label hosts are refused (search-domain names fail closed)".
- The main frame is additionally limited to the selected sites' host patterns and their SSO
  hosts. The policy is built once per unlock from the registry.
  Evidence: code `src/gate/guard.mjs` `createGuardPolicy`; test `test/gate/guard.test.mjs` "main frame allows only selected-site hosts, including normalised spellings".
- SSO hosts match by exact name, parent domain or a compiled regex.
  Evidence: code `src/gate/guard.mjs` `matchesSsoHost`; test `test/gate/guard.test.mjs` "main frame allows SSO hosts by exact name, parent domain and regex".
- When resolved addresses are supplied, every answer must be public. Loopback, RFC1918, CGNAT,
  link-local, multicast, ULA, documentation ranges and IPv4-embedded IPv6 forms are rejected.
  Evidence: code `src/gate/guard.mjs` `isPublicAddress`; test `test/gate/guard.test.mjs` "resolved addresses must all be public when provided".
- An empty, malformed or partly private answer set fails closed.
  Evidence: code `src/gate/guard.mjs` `checkAddresses`; test `test/gate/guard.test.mjs` "empty and malformed address sets fail closed".
- Firefox/Camoufox evaluates a PAC file for every request, including redirect hops. Private,
  loopback, IP-literal and unresolvable names go to a dead proxy; IPv6 answers are classified by
  hand because `isInNet` is IPv4-only. The PAC is installed as a data URL with the Firefox MIME
  type.
  Evidence: code `src/gate/pac.mjs` `buildPac`; test `test/gate/pac.test.mjs` "private names and IP literals go to the dead proxy before DNS".
  Evidence: code `src/gate/pac.mjs` `pacDataUrl`; test `test/gate/pac.test.mjs` "PAC source contains no URL-specific allowlist and pacDataUrl uses the right mime".
- The PAC is wired into the Camoufox launch preferences together with blocked service workers
  and the stored fingerprint.
  Evidence: code `src/gate/engine/camoufox.mjs` `buildLaunchOptions`; test `test/gate/engine-adapters.test.mjs` "camoufox launches with the PAC prefs, blocked workers and the stored fingerprint".
- Chromium has two guards: a Playwright route for the first request of every frame and all
  subresources, and a CDP `Fetch` handler (in `src/gate/engine/cdp.mjs`) for redirect hops on
  the page target AND on every out-of-process iframe target. The main frame id is read once
  at startup; the paused handler never awaits another CDP command.
  Evidence: code `src/gate/engine/chromium.mjs` `installRouteGuard`; test `test/gate/engine-adapters.test.mjs` "chromium route resolves names and blocks private answers".
  Evidence: code `src/gate/engine/cdp.mjs` `handlePaused`; test `test/gate/engine-adapters.test.mjs` "chromium CDP handler blocks redirect hops to private addresses".
- Redirect-hop DESTINATIONS are re-checked on the navigation outcome, not only on the
  request: Playwright calls a route handler only for the first url of a redirect chain (the
  routing NOTE in playwright-core's Page typings), so the Camoufox engine re-evaluates the
  FINAL url of every frame on `framenavigated` — main frame with the selected-sites
  allowlist, child frame with the iframe rule — and navigates a violating frame back to the
  last allowed page (`about:blank` for a child frame or a repeated violation, so the
  recovery cannot loop). The route guard stays the first line; the handler never awaits a
  Playwright command inside the event.
  Evidence: code `src/gate/engine/camoufox.mjs` `installOutcomeGuard`; test `test/gate/engine-outcome-guard.test.mjs` "camoufox framenavigated outcome guard re-checks the FINAL url of every frame (redirect hops, F2)".
  Evidence: code `src/gate/engine/camoufox.mjs` `installOutcomeGuard`; test `test/e2e/engine.e2e.mjs` "PASS redirect destinations re-checked on the navigation outcome (F2)".
- Chromium out-of-process iframes run as separate CDP targets whose requests the page
  session cannot see: the engine asks Playwright for each frame's own session
  (`context.newCDPSession(frame)`, which throws for same-process frames that the page session
  already covers) on `frameattached`/`framenavigated` and enables `Fetch` on it; every
  `Document` in a child target is decided with the iframe rule, not the main-frame
  allowlist. Wired and unit-tested; no Chromium binary exists in the review environment, so
  the real-browser behaviour of this path is not separately verified.
  Evidence: code `src/gate/engine/cdp.mjs` `installChildTargetGuard`; test `test/gate/engine-outcome-guard.test.mjs` "chromium CDP wiring: an out-of-process iframe target gets exactly one Fetch guard (F3)".
  Evidence: code `src/gate/engine/cdp.mjs` `childKind`; test `test/gate/engine-outcome-guard.test.mjs` "chromium CDP child target: redirect hops in an OOPIF are decided with the iframe rule (F3)".
- Chromium resolves each HTTP(S) host before allowing it, with a 3-second timeout and a 5-minute,
  500-entry cache. Unresolvable names return an empty set, which the guard treats as private.
  Evidence: code `src/gate/engine/chromium.mjs` `createResolver`; test `test/gate/engine-adapters.test.mjs` "chromium route resolves names and blocks private answers".
- Popups and `target=_blank` windows are closed; service workers are blocked in both engines;
  Chromium runs with `chromiumSandbox: true` and no `--no-sandbox`.
  Evidence: code `src/gate/engine/types.mjs` `closePopups`; test `test/gate/engine-adapters.test.mjs` "camoufox closes popups but never the main page".
  Evidence: code `src/gate/engine/chromium.mjs` `openBrowser`; test `test/gate/engine-adapters.test.mjs` "chromium launches sandboxed over a pipe with service workers blocked".
- Request metadata is reduced before it leaves the engine: URL without query or fragment, query
  parameter names, header names and body keys; no header value or body value is handed to the
  gate.
  Evidence: code `src/gate/engine/types.mjs` `toRequestInfo`; test `test/gate/engine-adapters.test.mjs` "camoufox exposes request metadata without header or body values".

I4 is verified. Document navigations, main frame and iframe documents alike, are HTTPS-only to a
public host; iframe documents are not restricted to the selected sites because SSO widgets live
elsewhere, and subresources keep the weaker network rule (plain HTTP to a public host,
`data:`/`blob:`; see the guard tests: `test/gate/guard.test.mjs` "iframe documents: https to any
public host is allowed, http is denied (I4 gap fix)" and the real-browser check
`test/e2e/engine.e2e.mjs`, where a blocked http iframe fired twice reaches the local server zero
times). The destination of every committed navigation is re-checked on the outcome, not only on
the first request of a redirect chain: Camoufox re-evaluates the final url of every frame on
`framenavigated`, and Chromium enables CDP `Fetch` on the page target and on every out-of-process
iframe target (no Chromium binary was available, so that path is unit-tested but not
browser-verified here).
Evidence: code `src/gate/engine/camoufox.mjs` `installOutcomeGuard`; test `test/gate/engine-outcome-guard.test.mjs` "camoufox framenavigated outcome guard re-checks the FINAL url of every frame (redirect hops, F2)".
Evidence: code `src/gate/engine/camoufox.mjs` `installOutcomeGuard`; test `test/e2e/engine.e2e.mjs` "PASS redirect destinations re-checked on the navigation outcome (F2)".
Evidence: code `src/gate/engine/cdp.mjs` `installChildTargetGuard`; test `test/gate/engine-outcome-guard.test.mjs` "chromium CDP wiring: an out-of-process iframe target gets exactly one Fetch guard (F3)".
Evidence: code `src/gate/engine/camoufox.mjs` `installOutcomeGuard`; test `test/gate/engine-outcome-guard.test.mjs` "camoufox framenavigated outcome guard re-checks the FINAL url of every frame (redirect hops, F2)".

Residual risk:

- The Chromium out-of-process-iframe hop guard is verified by unit tests only: the review
  environment has no Chromium binary (`~/.cache/ms-playwright` absent), so no real-browser run
  covered redirect hops inside a cross-site iframe in Chromium. The Camoufox outcome guard IS
  covered by the real-browser e2e.
- The Chromium guard checks a DNS answer and then lets the browser resolve again. A fast
  DNS-rebinding answer change between the check and the connection is not pinned. The PAC path
  is closer to the browser resolver but is not a connection pin either.
- WebSocket traffic is not covered by a dedicated test. The guard's URL checks apply to the
  requests the engines intercept; a WebSocket handshake that avoids the intercepted path is
  unverified.
- A site can still use its own origin, read its own data, fingerprint the browser and embed any
  public HTTPS content in an iframe (or HTTP/data content, per the gap above).
- Downloads and browser-internal pages are not separately modelled. The guard blocks the
  destinations it sees, not every browser feature.

## 9. Vault crypto and lockout

Threats: offline brute force of the passphrase, tampering or truncation, mixing the TOTP key with
the vault key, losing state on an interrupted write, defeating the lockout, TOTP replay, and key
material left in memory.

Mitigations:

- The vault key is `scrypt(passphrase, salt, N=2^17, r=8, p=1, 32 bytes)` with a fresh 16-byte
  salt. The envelope is `RVLT1 | salt | iv | tag | ciphertext`, AES-256-GCM, with AAD binding the
  magic, salt and site tag. Every decrypt failure produces one generic error.
  Evidence: code `src/vault/crypto.mjs` `deriveKey`; test `test/vault/crypto.test.mjs` "vault round-trip, wrong passphrase, tamper, truncation, magic".
- Every write uses a fresh random IV and the salt from which the key was derived; a key is never
  reused with a second IV.
  Evidence: code `src/vault/crypto.mjs` `encryptVaultWithKey`; test `test/vault/crypto.test.mjs` "WithKey: same salt, fresh IV per write, and caller owns the returned key".
- The AAD site tag is part of authentication. A blob encrypted for one tag does not open as
  another; the old untagged layout still opens.
  Evidence: code `src/vault/crypto.mjs` `decryptVaultWithKey`; test `test/vault/crypto.test.mjs` "siteTag: a vault of one site does not open as another; untagged layout still opens".
- `totp.enc` uses its own magic (`RTOT1`), its own random salt and its own scrypt key. The TOTP
  key is not the vault key, and the two formats never cross-open.
  Evidence: code `src/vault/crypto.mjs` `decryptTotpBlob`; test `test/vault/index.test.mjs` "I5: totp salt key is not the vault key; the passkey wrap opens profile.vault".
- Vault writes are atomic: a temp file is written, fsync'd and renamed; the previous file is kept
  as `<file>.bak`; files are 0600 inside a 0700 directory.
  Evidence: code `src/vault/fs.mjs` `writeFileAtomic`; test `test/vault/fs.test.mjs` "atomic write keeps .bak, leaves no .tmp and uses 0600".
- The vault directory is created 0700 and existing directories are tightened; on Windows the
  best-effort ACL restriction is kept.
  Evidence: code `src/vault/fs.mjs` `ensureVaultDir`; test `test/vault/fs.test.mjs` "ensureVaultDir creates nested 0700 directories and tightens existing ones".
- File names are single path components; separators, drive prefixes, `.` and `..` are rejected so
  a caller-supplied name cannot escape the vault directory.
  Evidence: code `src/vault/fs.mjs` `resolveVaultFile`; test `test/vault/fs.test.mjs` "vault file names are confined to the vault directory".
- Save is a merge, not an overwrite. Cookies and origins of unselected sites are kept exactly as
  decrypted; foreign/third-party entries are dropped from both sides.
  Evidence: code `src/vault/profile.mjs` `mergeProfileState`; test `test/vault/profile.test.mjs` "mergeProfileState: unselected sites byte-for-byte, selected replaced, foreign dropped".
- A selected site that the window never visited keeps its previous localStorage; Playwright's
  `storageState` lists only visited origins.
  Evidence: code `src/vault/profile.mjs` `keepBaseOrigin`; test `test/vault/profile.test.mjs` "mergeProfileState: a selected but never-visited origin keeps its localStorage".
- Only the selected sites' cookie families and origins are restored into the browser. Google/IdP
  cookies are not persisted unless a selected site's family includes them.
  Evidence: code `src/gate/unlock.mjs` `filterStorage`; test `test/gate/gate.test.mjs` "selection limits the guard and restore to the chosen site; goto is registry-only".
- A missing vault is a refusal, never a silent re-key; an unreadable vault is the same generic
  refusal as a wrong passphrase.
  Evidence: code `src/gate/unlock.mjs` `createUnlocker`; test `test/gate/gate.test.mjs` "missing vault, bad sites and a failed launch are generic refusals".
- TOTP is RFC 6238 (SHA-1, 30 s, 6 digits) over the current step and ±1. Every candidate is
  compared with `timingSafeEqual`; a counter at or below the persisted `lastCounter` is a replay
  and is rejected.
  Evidence: code `src/vault/totp.mjs` `verifyTotp`; test `test/vault/totp.test.mjs` "verifyTotp: window, replay, format".
  Evidence: code `src/vault/totp.mjs` `matchesCounter`; test `test/vault/totp.test.mjs` "replay guard: a persisted counter rejects the same code on the next attempt".
- The accepted TOTP counter is persisted before the unlock is forwarded; a failed write refuses
  the attempt.
  Evidence: code `src/ui/vault-gate.mjs` `verifyAndPersist`; test `test/ui/vault-gate.test.mjs` "unlock: code + passphrase forwards only the unwrapped vault key".
- Three consecutive failures start a persistent lockout: `15 min × 2^lockouts`, capped at 24 h.
  A corrupt or unreadable lockout file fails closed; a success resets the consecutive count but
  keeps the lockout level.
  Evidence: code `src/vault/lockout.mjs` `recordFailure`; test `test/vault/lockout.test.mjs` "lockout progression, persistence and exponential back-off".
  Evidence: code `src/vault/lockout.mjs` `lockoutState`; test `test/vault/lockout.test.mjs` "corrupt or unreadable lockout state fails closed and is left alone".
- The locking failure burns the pairing and clears the session; the UI's burn hook closes the
  server, and the entry point maps the `lockout` reason to exit code 1 so the supervisor stops
  the stack.
  Evidence: code `src/ui/vault-gate.mjs` `refuseAfter`; test `test/ui/vault-gate.test.mjs` "lockout: three failures burn the link and persist the lockout".
- Wrong passphrase, wrong code, wrong PRF, malformed shape and a dead gate all return the same
  `403 {"error":"no"}`, padded to 2500 ms; `gateBusy` serialises attempts.
  Evidence: code `src/ui/vault-gate.mjs` `PAD_MS`; test `test/ui/vault-gate.test.mjs` "unlock: a wrong passphrase is the same refusal and failure as a wrong code".
  Evidence: code `src/ui/vault-gate.mjs` `begin`; test `test/ui/vault-gate.test.mjs` "unlock: gateBusy refuses a concurrent attempt but the first one completes".
- The unlock window is a hard stop measured from a successful unlock, even while the owner keeps
  acting.
  Evidence: code `src/gate/timers.mjs` `startUnlockWindow`; test `test/gate/timers-http.test.mjs` "the unlock window is a hard stop even when the owner keeps acting".
- Key buffers are zeroed at shutdown, and the unlock path drops the request's references and
  zeroes any key it does not commit.
  Evidence: code `src/gate/state.mjs` `zeroKeys`; test `test/gate/state.test.mjs` "zeroKeys fills the key buffers and drops the base state; idempotent".

Residual risk:

- An attacker with the vault files can run an offline passphrase search. scrypt with 2^17 makes
  each guess expensive but cannot rescue a weak passphrase.
- A writer can roll `profile.vault`, `totp.enc` or `passkey.enc` back to a `.bak`. A rolled-back
  `lastCounter` could make an already-used TOTP code acceptable again. This requires file write
  access, which is the same-OS-user case.
- Deleting `lockout.json` resets the lockout. That is also same-OS-user access.
- During an unlock window the vault key is in process memory; the model does not protect against
  memory inspection.
- The unlock shape accepts a 12–256 character passphrase; the 20-character, three-class policy is
  enforced only at enrollment.
- `profile.vault` is one profile for all sites. Isolation comes from the selected families in
  memory and in the save merge, not from separate encrypted files per site.
- The burn-to-process-exit wiring is not covered by a dedicated test: the burn state, pairing
  clear and lockout persistence are tested, and any child exit stops the stack is tested
  separately, but the exact `onBurn` close path has no end-to-end test.

## 10. Passkey wrap

Threats: a stolen `passkey.enc`, a wrong or attacker-chosen PRF, a tampered or truncated wrap, a
rolled-back salt, enrollment without the second factor, and PRF material leaking into logs or the
network.

Mitigations:

- `passkey.enc` is plain JSON by design. It holds the credential id, RP id, PRF salt, wrapped key
  and advisory counter; it holds no usable secret. The shape is validated and anything unexpected
  means "no passkey".
  Evidence: code `src/vault/passkey.mjs` `parsePasskeyState`; test `test/vault/passkey.test.mjs` "passkey state: a valid blob parses, every broken shape returns null".
- `GET /mode` exposes only `credentialId`, `rpId` and `prfSalt`, never the wrapped key.
  Evidence: code `src/ui/passkey-routes.mjs` `handleMode`; test `test/ui/passkey.test.mjs` "passkey-add: mode exposes only the public passkey fields".
- The wrapping key is `HKDF-SHA256(PRF output, PRF salt, frozen info, 32)`. The PRF salt is part
  of the derivation, so a different or rolled-back salt cannot unwrap.
  Evidence: code `src/vault/passkey.mjs` `prfWrappingKey`; test `test/vault/passkey.test.mjs` "PRF: same output and salt give the same wrapping key; a different output does not".
  Evidence: code `src/vault/passkey.mjs` `unwrapVaultKey`; test `test/vault/passkey.test.mjs` "the wrapping key is bound to the salt, so a rolled-back salt cannot unwrap".
- The 32-byte vault key is wrapped with AES-256-GCM under the KEK, AAD `RPK1`, layout
  `iv | tag | ciphertext`. A wrong PRF, a tampered blob and a truncated blob are one generic
  failure.
  Evidence: code `src/vault/passkey.mjs` `wrapVaultKey`; test `test/vault/passkey.test.mjs` "wrap -> unwrap round-trips the vault key".
  Evidence: code `src/vault/passkey.mjs` `unwrapVaultKey`; test `test/vault/passkey.test.mjs` "a wrong PRF, a tampered blob and a truncated blob fail with the same generic error".
- Enrollment requires a fresh TOTP code and the passphrase once, proves the passphrase opens
  `profile.vault`, and only then writes the wrap.
  Evidence: code `src/ui/passkey-routes.mjs` `handlePasskeyAdd`; test `test/ui/passkey.test.mjs` "passkey-add: requires both factors, writes the frozen JSON shape and updates mode".
- The forwarded 32-byte key is the key that actually opens `profile.vault`; the test decrypts the
  vault with it.
  Evidence: code `src/ui/passkey-routes.mjs` `writePasskey`; test `test/ui/passkey.test.mjs` "passkey-unlock: forwards the unwrapped key that actually opens profile.vault".
- A wrong PRF is one generic refusal, counts as a lockout failure, and never reaches the gate.
  Evidence: code `src/ui/passkey-routes.mjs` `handlePasskeyUnlock`; test `test/ui/passkey.test.mjs` "passkey-unlock: a wrong PRF is one generic failure and never reaches the gate".
- Wrong PRF and wrong code produce the same generic error, and a full wrong-PRF lockout burns the
  pairing exactly like a wrong code.
  Evidence: code `src/ui/vault-gate.mjs` `refuse`; test `test/ui/passkey.test.mjs` "passkey: wrong PRF and wrong code produce the same generic error".
  Evidence: code `src/ui/vault-gate.mjs` `refuseAfter`; test `test/ui/passkey.test.mjs` "passkey: a full wrong-PRF lockout burns the pairing like a wrong code".
- Removal requires the TOTP code and the passphrase, then deletes `passkey.enc` and its backup.
  Evidence: code `src/ui/passkey-routes.mjs` `handlePasskeyRemove`; test `test/ui/passkey.test.mjs` "passkey-remove: code + passphrase delete the file and mode falls back".
- The PRF output is zeroed in `finally` blocks and is never stored, forwarded or logged. The PRF
  salt is stored in `passkey.enc` by design and is zeroed after use. Only the unwrapped vault key
  is forwarded.
  Evidence: code `src/ui/passkey-routes.mjs` `zero`; test `test/ui/redaction.test.mjs` "logs: a full scripted session contains none of the secrets".

Residual risk:

- Passkey unlock is tested with only one commercial passkey provider on iOS Safari. Another
  authenticator may not support the PRF extension, may return a different output for the same
  salt, or may require a different RP id. TOTP + passphrase always remains available.
- A malicious or compromised authenticator can return a chosen PRF value. If it also obtains
  `passkey.enc`, it can try to brute-force the wrap; the model trusts the authenticator.
- The assertion counter is advisory. No public key is held, so a cloned authenticator is not
  detected.
- `passkey.enc` can be copied or rolled back by anyone with file access. The salt binding stops a
  different salt from unwrapping; it does not stop a complete older file from being replayed.

## 11. Capture and log hygiene

Threats: credentials or page content written to logs, screenshots or files; request and response
bodies captured; bearer tokens, pairing keys, TOTP codes, passphrases or PRF output appearing in
diagnostics.

Mitigations:

- The capture subsystem is gone. There are no `apiget`, `auth`, `headers`, `reqkeys` or
  `captures` routes, no `index.jsonl` / `NNNN.json` files, and no request-header capture. The
  route table test asserts the removals.
  Evidence: code `src/gate/routes.mjs` `ROUTE_SPECS`; test `test/gate/routes.test.mjs` "removed §5.5 routes and the in-gate page are absent".
- The only request log is the opt-in, in-memory `reqlog`. It keeps the URL without query, query
  parameter names, header names and body keys; it keeps no header values, body values or
  response bodies. It is capped at 300 entries and scoped to one site.
  Evidence: code `src/gate/credential-access.mjs` `createCredentialAccess`; test `test/gate/credential-access.test.mjs` "reqlog keeps metadata only, filters by scope, honours n/grep and the 300 cap".
- Recording is additionally gated on the agent being open: nothing is recorded before Done, even
  when `reqlog` is enabled.
  Evidence: code `src/gate/credential-access.mjs` `createCredentialAccess`; test `test/gate/credential-access.test.mjs` "recording is additionally gated on the agent being open (nothing before Done)".
- The credential scope is one site: `startSite` when selected, otherwise the first selected
  site. Sibling sites, third-party hosts and IdP hosts outside that family are not readable.
  Evidence: code `src/gate/credential-access.mjs` `createCredentialAccess`; test `test/gate/credential-access.test.mjs` "scope is one site: startSite when selected, else the first selected".
- `clear()` unsubscribes and empties the log; shutdown calls it before the browser closes.
  Evidence: code `src/gate/credential-access.mjs` `clear`; test `test/gate/credential-access.test.mjs` "disabled access never subscribes and clear unsubscribes and empties".
- Typed text and inserted text are never echoed or logged. The phone `type` route caps text at
  200 characters; the agent `insert` route caps at 6000 characters and never submits.
  Evidence: code `src/gate/server.mjs` `handleType`; test `test/gate/gate.test.mjs` "phone actions map to the Session API; text is capped and never echoed".
- Screenshots stay in memory. The frame source reuses a frame for 300 ms and allows at most one
  screenshot in flight, so a polling phone cannot queue unbounded browser work.
  Evidence: code `src/gate/frames.mjs` `createFrameSource`; test `test/gate/frames.test.mjs` "frames are reused for 300 ms by default and refreshed after".
- The logger redacts secret-shaped keys recursively (`token`, `cookie`, `authorization`,
  `password`, `passphrase`, `secret`, `prf`, `credential`, `session`, API/private/access keys)
  and redacts `?k=` values, long hex runs, JWT-like strings and long base64 blobs in free text.
  Evidence: code `src/logger.mjs` `SECRET_KEY`; test `test/logger.test.mjs` "redacts secret keys recursively through objects and arrays".
  Evidence: code `src/logger.mjs` `redactText`; test `test/logger.test.mjs` "redacts pairing keys and long blobs in URLs and messages".
- The logger writes one JSON object per line and never includes a stack at info level.
  Evidence: code `src/logger.mjs` `createLogger`; test `test/logger.test.mjs` "emits one JSON object per line with injected time".
- A full scripted session with unsafe access on is checked end to end: no token, passphrase,
  cookie, storage value, fetch body, inserted text, Authorization value, PRF output or forwarded
  vault key appears in logs, stdout, stderr or any file under the home directory.
  Evidence: code `src/logger.mjs` `createLogger`; test `test/gate/security.test.mjs` "a full scripted session leaks no secret into logs, stdout, stderr or the temp dir".
- The UI-side full session test covers the pairing key, phone token, passphrase, TOTP secret,
  enrollment code, passkey code, unlock code, PRF output, PRF salt, forwarded vault key, session
  cookie and credential id. The gate client builds request bodies without logging them.
  Evidence: code `src/ui/proxy.mjs` `gateRequest`; test `test/ui/redaction.test.mjs` "logs: a full scripted session contains none of the secrets".

Residual risk:

- With `agent.unsafeCredentialAccess` on, the agent receives cookie values, storage values and
  `fetch` response bodies by design. The log stays clean; the agent is the recipient.
- `text`, `snap` and `probe` give the agent page content after Done. That is the product, not a
  leak.
- Redaction is pattern-based. A secret that does not look like a secret and is passed as a log
  message would not be caught; the code avoids logging such values, but the safety net is not a
  formal taint tracker.
- An engine or operating-system error message can contain a path or a page fragment. Unexpected
  gate errors are truncated to 120 characters and the logger redacts long token-like strings,
  but arbitrary prose is not filtered.
- The phone page shows server-provided strings in status and error regions; the client uses
  `textContent`, so they cannot execute script, but they can still be misleading if a server
  string is attacker-influenced. Server strings are generated by the UI, not by the network.

## 12. Supervisor lifecycle

Threats: orphaned children or browser after the supervisor dies, secrets in argv or the
environment, a stale pairing link or Tailscale mapping, a stack that nobody paired with staying
up, restart loops, and a shutdown that loses the vault.

Mitigations:

- Children receive one JSON boot line on stdin. Secrets never appear in argv or the environment;
  the supervisor keeps the pipe open. stdin EOF means the supervisor died, and the child shuts
  down cleanly.
  Evidence: code `src/run/children.mjs` `spawnChild`; test `test/run/supervisor.test.mjs` "secrets never in argv/env; boot is ONE stdin line per child; no secret in logs/stdout".
- Any child exit, any handled signal, or the pair-window expiry stops everything. Nothing is
  restarted; concurrent triggers coalesce into one stop.
  Evidence: code `src/run/shutdown.mjs` `stopAll`; test `test/run/supervisor-failures.test.mjs` "gate dies after ready -> code 1, reason names the child, run dir emptied".
- Shutdown order: POST `close` to the gate so the vault is saved, wait up to 10 s for the gate
  child to finish its bounded save and exit, then end the remaining children's stdin and kill
  what is left, run `tailscale serve --https=<port> off`, remove the pair link, `stack.json`
  and `agent.token`. The supervisor never ends the gate's stdin before the save completes.
  Evidence: code `src/run/shutdown.mjs` `doStop`; test `test/run/supervisor.test.mjs` "happy path (mode none): READY once, files 0600, SIGTERM cleans everything, code 0".
  Evidence: code `src/run/shutdown.mjs` `doStop`; test `test/run/supervisor-failures.test.mjs` "F4: the gate gets its full 5 s vault save before the supervisor exits (10 s ceiling)".
- A stack nobody paired with stops itself after `ui.pairWindowMin`; a pairing within the window
  keeps it alive.
  Evidence: code `src/run/supervisor.mjs` `runStack`; test `test/run/supervisor-failures.test.mjs` "pair-window expiry with nobody paired -> self-stop code 0, cleanup".
- `tailscale serve` runs as a foreground child, never with `--bg`. Normal `stop()` kills it and
  runs `serve off`; the SIGKILL caveat is in the residual list.
  Evidence: code `src/run/tailscale.mjs` `startServe`; test `test/run/tailscale.test.mjs` "startServe spawns the foreground mapping and stop() runs serve off exactly once".
- The pair-link file and the stack descriptor are removed at shutdown; a missing file is not an
  error.
  Evidence: code `src/run/links.mjs` `removePairLinkFile`; test `test/run/links.test.mjs` "removePairLinkFile removes the file and tolerates a missing one".
- A live stack is refused with a clear usage error; stale `stack.json` files are replaced.
  Evidence: code `src/run/stack-file.mjs` `readStackFile`; test `test/run/supervisor.test.mjs` "live stack refusal: UsageError, nothing spawned, files untouched".
- TTL, idle expiry and the unlock window all route to the same shutdown. Idle counts only real
  actions: `frame` and `status` polling never refresh it.
  Evidence: code `src/gate/timers.mjs` `createTimers`; test `test/gate/timers-http.test.mjs` "status and frame polling do not keep the idle timer alive".
- The gate saves the vault before zeroing keys and closing the browser; save and shutdown are
  idempotent and coalesce.
  Evidence: code `src/gate/lifecycle.mjs` `createShutdown`; test `test/gate/gate.test.mjs` "lock and close respond then shut down; concurrent close calls coalesce".
- The supervisor passes the configured TTL, idle and unlock minutes to the timer service.
  Evidence: code `src/gate/wiring.mjs` `createTimersFor`; test `test/gate/timers-http.test.mjs` "TTL from gate start stops the stack with reason ttl".

Residual risk:

- A SIGKILL of the whole process group cannot run the shutdown sequence. Children see stdin EOF
  and try to stop, but `serve off`, link deletion and `stack.json` removal may not run. The next
  start replaces stale files; a stale Tailscale mapping may remain until `tailscale serve off`
  is run by the owner or the mapping is replaced.
- The supervisor is not a sandbox. Children run as the same OS user and inherit the environment,
  including `NODE_OPTIONS`; a same-OS-user attacker is outside the model.
- A child that ignores stdin EOF is killed after the wait window; there is no stronger
  containment.
- The pair-window timer starts before boot, so a slow boot consumes part of the window. That is a
  availability trade-off, not a security failure.

## 13. Remote exposure

Threats: a tailnet or tunnel peer reaching the UI, DNS rebinding, Host header spoofing, CSRF,
unauthenticated endpoints, a misconfigured public tunnel, and a Tailscale ACL gap.

Mitigations:

- The gate and the UI bind `127.0.0.1` only. The gate entry test asserts the loopback bind; the UI
  bind is in `listenOn` and the entry test exercises it on loopback. No test attempts a
  non-loopback connection to the UI.
  Evidence: code `src/gate/index.mjs` `listen`; test `test/gate/main.test.mjs` "valid boot prints ready, binds 127.0.0.1, and stdin EOF prints stopped + exits 0".
  Evidence: code `src/ui/index.mjs` `listenOn`; test `test/ui/main.test.mjs` "main: boot line -> ready, /open works, stdin EOF -> stopped + exit 0".
- The UI checks the `Host` header against an explicit allow-list before the pairing key, the
  session cookie or any routing. Entries without a port match the bare host or the actual listen
  port, never a different port. Matching is case-insensitive.
  Evidence: code `src/ui/boot.mjs` `hostAllowed`; test `test/ui/boot.test.mjs` "host allow-list is case-insensitive, port-aware and fail-closed".
- The Host check runs before the key, so a DNS-rebinding name is 421 even with a valid key.
  Evidence: code `src/ui/boot.mjs` `hostAllowed`; test `test/ui/pairing.test.mjs` "pairing: Host is allow-listed case-insensitively and port-aware before the key".
- The supervisor builds `uiHosts` from the Tailscale DNS name and serve port, or from loopback
  hosts in local mode, plus the configured `ui.hosts`.
  Evidence: code `src/run/children.mjs` `uiHostsFor`; test `test/run/supervisor.test.mjs` "happy path tailscale-serve: dns in link + uiHosts, serve on/off recorded, cleanup".
- POSTs require the exact Origin and a JSON content type. In `remote.mode: "none"` the same-host
  `http` origin is also accepted because the local UI is HTTP on loopback; in `tailscale-serve`
  only `https` is accepted.
  Evidence: code `src/ui/http-helpers.mjs` `postCheckStatus`; test `test/ui/routes.test.mjs` "POSTs: the http Origin hook only exists when remote.mode is none".
- `/open` remains Host-gated and returns only `{open, until}`.
  Evidence: code `src/ui/router.mjs` `openRoute`; test `test/ui/open-finish.test.mjs` "/open: still enforces the Host allow-list".
- `tailscaleDnsName` fails with a clear `ConfigError` when Tailscale is missing, not running,
  MagicDNS is off or HTTPS certificates are off; the supervisor does not start a half-mapped
  stack.
  Evidence: code `src/run/tailscale.mjs` `tailscaleDnsName`; test `test/run/tailscale.test.mjs` "tailscaleDnsName: clear ConfigError when not running / MagicDNS off / HTTPS certs off".
  Evidence: code `src/run/supervisor.mjs` `runStack`; test `test/run/supervisor-failures.test.mjs` "tailscale not running -> ConfigError before any child is spawned".
- The serve mapping is probed before the `READY` line. Any HTTP answer counts as mapped; a network
  failure stops the startup and runs the cleanup.
  Evidence: code `src/run/tailscale.mjs` `probeServe`; test `test/run/tailscale.test.mjs` "probeServe: any HTTP status answers, network failure does not".
- A failed serve probe stops the stack and still runs `serve off`.
  Evidence: code `src/run/supervisor.mjs` `startTailscale`; test `test/run/supervisor-failures.test.mjs` "tailscale probe failure -> code 1, serve off still runs, cleanup".
  Residual risk:

- Anyone on the tailnet can reach the UI and read `/open`. Without the pairing key or a paired
  session, nothing else is reachable; the key remains the gate.
- Tailscale device trust, ACLs and key expiry are outside the code. A compromised tailnet device
  that obtains the link can race the owner for the single pairing.
- A public tunnel (the Cloudflare recipe is documentation only) exposes the UI to the internet.
  The owner must add the tunnel host to `ui.hosts`; if that is done, the pairing key and session
  are the only gates. The code does not provide DDoS protection, IP allow-listing or bot
  detection.
- A local web page can still send requests to `127.0.0.1:9341`. The Host check blocks a
  rebinding name; the session cookie is `SameSite=Strict` and POSTs need the exact Origin, so a
  cross-site page cannot act as the owner. `/open` may be reachable, but its response is not
  readable cross-origin.
- The UI does not terminate TLS itself. TLS is provided by the Tailscale serve mapping or the
  owner's tunnel; a plaintext local UI is visible to same-OS-user processes.

## 14. Known limits

These are deliberate choices or accepted risks, not hidden failures.

- **Same-OS-user attacker.** A process running as the owner can read `profile.vault`,
  `totp.enc`, `passkey.enc`, `lockout.json`, `agent.token`, `pair_link.txt` and the supervisor's
  memory; it can call both loopback ports, reset the lockout, roll back a `.bak`, or launch the
  code with its own `NODE_OPTIONS`. Nothing in v0.1 defends against this. The vault encryption
  protects data at rest and against a copied file, not against a process that already runs as the
  owner.
- **The agent can read page content by design.** After Done, `snap`, `text` and `probe` return
  screenshots, visible text and form geometry. With `agent.input` on, `click` and `insert` let the
  agent click and type. `insert` never presses Enter; `click` can click a submit control. The
  agent cannot call `done`, `pair` or `unlock`.
- **A compromised phone is the owner.** A phone with the session cookie can see the stream and
  type. A phone with the passkey can unlock. The code has no device attestation and cannot tell a
  stolen phone from the owner's phone.
- **One passkey provider.** Passkey unlock is tested with one commercial provider on iOS Safari.
  Other providers may not implement the PRF extension or may use different RP-id rules. TOTP +
  passphrase is the always-available fallback.
- **A malicious allowed site is trusted inside its origin.** It can read its own cookies and
  storage, fingerprint the browser and embed public content. The guard confines destinations,
  not the site's own behaviour.
- **DNS rebinding is narrowed, not eliminated.** The guard checks resolved answers; it does not
  pin the socket to the checked address. A very fast rebinding answer can still race the check.
- **Subresources are weaker than document navigations.** `evaluateRequest` permits `http:` to a
  public host and `data:`/`blob:`, and does not restrict subresources to the selected sites.
- **WebSockets are not separately tested.** The guard checks the requests the engines intercept;
  no test covers a WebSocket handshake end to end.
- **Offline vault attack.** scrypt makes each passphrase guess expensive, but a weak passphrase
  can still be recovered offline. The enrollment policy is stronger than the unlock policy.
- **Rollback and lockout reset.** A writer can restore a `.bak` or delete `lockout.json`. This is
  the same-OS-user case; a remote attacker cannot do it.
- **Windows ACL is best effort.** POSIX directories are 0700; on Windows the `icacls` restriction
  can fail and startup continues.
- **No browser or OS hardening beyond the guard.** A malicious browser build, an extension, a
  keylogger or a screen recorder is outside the model.
- **The pairing link is a bearer credential.** It is expected to travel through the agent and a
  chat or note; one-use and 15 minutes limit replay, not interception before first use.
- **`agent.unsafeCredentialAccess` is a deliberate downgrade.** It gives the agent cookie values,
  storage values and `fetch` responses for one site. It is off by default and logs a warning.
- **The agent token is not protected from same-user processes.** It is a 0600 file and a URL path
  segment; a same-OS-user process can read it.
- **The `doneRedirect` target is owner-controlled.** It must be a non-loopback `https` URL without
  userinfo, but the owner can point it at any site.
- **Tailscale and tunnel configuration are outside the code.** ACLs, device trust, DNS and
  certificate issuance are the owner's responsibility.

## 15. Not in v0.1

- The `apiget`, `auth`, `headers`, `reqkeys` and `captures` routes.
- The `index.jsonl` / `NNNN.json` capture files and `api_log.jsonl`.
- Request-header capture, response-body capture and token-like response filtering.
- The in-gate phone page (`GET /<phoneToken>/`); the UI server serves the page.
- The single `DEV_MODE` switch; `agent.input` and `agent.unsafeCredentialAccess` replace it, and
  `DEV_MODE` is not read.
- The Windows DPAPI helpers for the TOTP secret.
- One vault per site or a site-specific AAD tag; v0.1 uses one `profile.vault` with the tag
  `profile`.
- The capture listener that ran before Done.
- Automatic restart or process supervision beyond stop-all.
- Multi-tenant accounts, telemetry and a hosted service.
- Built-in Cloudflare Tunnel support; the Cloudflare recipe is documentation only.
- Any bot-detection avoidance feature; the product is not a scraper and does not conceal automation.
- A generic, site-file-declared API allow-list; a later version may add one.

## 16. Invariants I1-I10

| Invariant | Section                                                                   | Evidence                                                                                                                                                                                                                                                                                 | Verdict  |
| --------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| I1        | [§5](#5-pairing-link), [§6](#6-phone-session), [§13](#13-remote-exposure) | `src/ui/boot.mjs` `hostAllowed`, `src/ui/pairing.mjs` `reserve`, `src/ui/session.mjs` `sessionCookie`, `src/ui/security-headers.mjs` `SECURITY_HEADERS`; tests in `test/ui/pairing.test.mjs`, `test/ui/headers.test.mjs`                                                                 | VERIFIED |
| I2        | [§7](#7-roles-and-agent-locking)                                          | `src/gate/routes.mjs` `ROUTE_SPECS` / `decideGate`; `test/gate/routes.test.mjs` "EVERY route x state x role has the exact documented gate outcome"                                                                                                                                       | VERIFIED |
| I3        | [§11](#11-capture-and-log-hygiene)                                        | `src/gate/credential-access.mjs` `createCredentialAccess`; `test/gate/credential-access.test.mjs` "reqlog keeps metadata only, filters by scope, honours n/grep and the 300 cap"                                                                                                         | VERIFIED |
| I4        | [§8](#8-navigation-guard)                                                 | `src/gate/guard.mjs` `evaluateNavigation`, `evaluateFrameDocument`; `src/gate/engine/camoufox.mjs` `installOutcomeGuard`; `src/gate/engine/cdp.mjs` `installChildTargetGuard`; tests in `test/gate/engine-outcome-guard.test.mjs`, `test/gate/guard.test.mjs`, `test/e2e/engine.e2e.mjs` | VERIFIED |
| I5        | [§9](#9-vault-crypto-and-lockout)                                         | `src/vault/crypto.mjs` `deriveKey`, `src/vault/lockout.mjs` `recordFailure`; `test/vault/crypto.test.mjs`, `test/vault/lockout.test.mjs`                                                                                                                                                 | VERIFIED |
| I6        | [§9](#9-vault-crypto-and-lockout)                                         | `src/vault/profile.mjs` `mergeProfileState`; `test/vault/profile.test.mjs` "mergeProfileState: unselected sites byte-for-byte, selected replaced, foreign dropped"                                                                                                                       | VERIFIED |
| I7        | [§12](#12-supervisor-lifecycle)                                           | `src/run/shutdown.mjs` `stopAll`, `src/run/supervisor.mjs` `runStack`; `test/run/supervisor-failures.test.mjs` "gate dies after ready -> code 1, reason names the child, run dir emptied"                                                                                                | VERIFIED |
| I8        | [§10](#10-passkey-wrap)                                                   | `src/ui/passkey-routes.mjs` `handlePasskeyAdd`, `src/vault/totp.mjs` `verifyTotp`; `test/ui/passkey.test.mjs` "passkey-add: requires both factors, writes the frozen JSON shape and updates mode"                                                                                        | VERIFIED |
| I9        | [§11](#11-capture-and-log-hygiene)                                        | `src/logger.mjs` `SECRET_KEY`, `src/logger.mjs` `redactText`; `test/logger.test.mjs`, `test/gate/security.test.mjs`                                                                                                                                                                      | VERIFIED |
| I10       | [§6](#6-phone-session)                                                    | `src/ui/page/client/page.js` served by `src/ui/router.mjs` `serveAsset`; `test/ui-page/render.test.mjs` "every served asset parses: page.js with vm.Script, page.css sanity-checked"                                                                                                     | VERIFIED |

Notes on the verdicts:

- I1 is verified with one deliberate exception: in `remote.mode: "none"` the UI is plain HTTP on
  loopback, so the POST Origin check accepts the exact `http://<Host>` origin as well as HTTPS.
  In `tailscale-serve` only HTTPS is accepted.
- I3 is verified for the v0.1 surface. The `apiget` validation in the old invariant no longer
  exists because the route and the capture files are removed; the surviving rule is the opt-in,
  metadata-only, agent-open-gated `reqlog`.
- I4 is verified for document navigations: the main frame is HTTPS-only and confined to the
  selected sites, and iframe documents are HTTPS-only to a public host (not confined to the
  selected sites, because SSO widgets live elsewhere). Subresources keep the weaker rule above.
  Redirect-hop destinations are enforced on the navigation outcome: in Camoufox by the
  `framenavigated` outcome guard (real-browser e2e verified) and in Chromium by `Fetch` on the page
  and every out-of-process iframe target (unit-tested; no Chromium binary was available, so that
  one path remains UNVERIFIED against a real browser).
- I7 is verified. The old "delete the dev log at shutdown" clause has no analogue because no dev
  log exists; the in-memory request log is cleared at shutdown.
