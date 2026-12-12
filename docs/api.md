# HTTP API reference

`tapin` runs two HTTP servers, both bound to `127.0.0.1` only. The **gate** is the agent API: it owns
the browser and the encrypted session vault, listens on `127.0.0.1:<gatePort>` (default
`gate.port` 9340, `src/config.mjs` schema), and authenticates every call with a secret token in
the **first path segment** (`/<token>/<route>`). The **phone UI server** listens on
`127.0.0.1:<uiPort>` (default `ui.port` 9341), serves the phone page, runs the vault unlock
(TOTP + passphrase or passkey), and proxies a fixed allow-list of phone routes to the gate with its
own phone token. It is meant to be exposed to the phone only through the supervisor's optional
`tailscale serve` mapping (see [docs/supervisor.md](supervisor.md)); the agent talks to the gate
directly on loopback, and AI agents reach the same agent routes through the MCP server (see
[docs/mcp.md](mcp.md)).

All examples below were produced by running this code (gate started with the in-repo `FakeEngine`
behind a real HTTP server; the UI server running against that gate). Tokens, ports, timestamps and
random values are replaced by `<placeholders>`; everything else is verbatim wire output.
`test/docs/api-doc.test.mjs` asserts the documented response shapes against a live gate and fails
if a route is missing from this document or documented here but absent from the route table.

Code references use module path + exported symbol or route-table entry only (no line numbers):
the gate's single source of truth is the route table `ROUTES` / `ROUTE_SPECS` in
`src/gate/routes.mjs`; the UI server's route sets are `PROXY_GET_ROUTES`, `PROXY_POST_ROUTES`,
`LOCAL_GET_ROUTES`, `LOCAL_POST_ROUTES` in `src/ui/router.mjs`.

## Conventions

### Servers

| server   | bind                                        | default port       | auth                                        |
| -------- | ------------------------------------------- | ------------------ | ------------------------------------------- |
| gate     | `127.0.0.1` (`src/gate/index.mjs` `listen`) | `gate.port` = 9340 | token in the first path segment             |
| phone UI | `127.0.0.1` (`src/ui/index.mjs` `listenOn`) | `ui.port` = 9341   | session cookie `s` (pairing key `?k=` once) |

Both servers are spawned by the supervisor with a one-line JSON boot message on stdin; that boot
protocol is not part of this document — see [docs/supervisor.md](supervisor.md) and
[docs/gate.md](gate.md).

### Gate authentication and roles

- URL shape: `/<token>/<route>` — the first path segment is the token, the second the route name
  (`src/gate/http.mjs` `requestTarget`).
- Tokens are 24–64 lowercase hex chars, minted by the supervisor and passed to the gate only in its
  boot message; the two role tokens must be distinct (`src/gate/boot.mjs` `validateBootMessage`).
- An unknown token answers `404` with `text/plain` body `not found`. Both role comparisons always
  run before the answer, using `crypto.timingSafeEqual` over equal-length padded buffers, so an
  unknown token costs the same work as a known one (`src/gate/tokens.mjs` `resolveRole`,
  `constantTimeEqual`).
- Roles: **phone** and **agent**. `status` is callable by both (`src/gate/routes.mjs` `ROUTES`
  entry `status`, role `both`). A route of the other role, an unknown route, and a route disabled
  by a capability flag (below) all answer identically: `404 {"error":"route"}`
  (`src/gate/routes.mjs` `decideGate`, `createRouteTable`).

### Gate request/response conventions

- Every response carries `cache-control: no-store`. JSON bodies are `application/json;
charset=utf-8`; screenshots are `image/jpeg` (`src/gate/http.mjs` `sendResult`).
- POST bodies are JSON objects capped at 20000 characters: over the cap answers
  `413 {"error":"body too large"}`; invalid or empty JSON behaves like `{}`
  (`src/gate/http.mjs` `readJson`).
- Method handling (`src/gate/routes.mjs` `methodRejection`, applied by `decideGate`): POST on a
  GET-only route answers `404 {"error":"route"}`; any other wrong method on a POST route answers
  `405 {"error":"method"}`.
- Errors are JSON `{"error":"..."}`. Typed errors map to fixed answers (`src/gate/http.mjs`
  `errorResult`): `LockedError` → `403 {"error":"locked"}`, `GuardError` →
  `400 {"error":"host not allowed"}`, vault/unlock failure → `403 {"error":"no"}` (handler in
  `src/gate/server.mjs`), anything unexpected → `500 {"error":"<message, max 120 chars>"}` — a
  stack trace never reaches the wire.
- Example error answers, all captured live:

```
POST /<agentToken>/snap   (POST on a GET-only route)  → 404 {"error":"route"}
PUT  /<phoneToken>/done                                → 405 {"error":"method"}
GET  /<agentToken>/nope                               → 404 {"error":"route"}
POST /<agentToken>/done   (agent on a phone route)    → 404 {"error":"route"}
GET  /<unknown-token>/status                           → 404 text/plain "not found"
POST /<agentToken>/nav    (30 KB body)                 → 413 {"error":"body too large"}
```

### Gate capability flags

Two config flags decide whether whole route groups exist at all (`src/gate/routes.mjs`
`createRouteTable`): `agent.input` (default `true`) gates `click` and `insert`;
`agent.unsafeCredentialAccess` (default `false`) gates `cookies`, `storage`, `reqlog`, `fetch`
and logs a loud warning banner at startup (`src/config.mjs` `securityWarnings`). A disabled
route answers exactly like an unknown route (`404 {"error":"route"}`).

## The gate state machine and the locked/unlocked/done order

The gate has three internal phases — `locked`, `unlocking`, `unlocked` — and the wire exposes
two: `locked` and `unlocked` (`src/gate/state.mjs` `wireState`). While `locked` there is no
browser session, no site selection and no key.

- `POST unlock` / `POST unlock-vaultkey` (phone role) move `locked` → `unlocked` after the vault
  decrypts, the site selection is validated and the browser launches (`src/gate/unlock.mjs`
  `createUnlocker`). A hard stop `unlockMin` minutes (default 30) after unlock ends the window
  (`src/gate/timers.mjs` `startUnlockWindow`).
- The agent side is `agentOpen(state)` = `unlocked && agentGate` (`src/gate/state.mjs`). The agent
  is open when the unlock restored a saved session (cookies > 0) **or** when the owner pressed
  Done. Until then every agent route except `status` and `close` answers
  `403 {"error":"locked"}` (`src/gate/routes.mjs` `decideGate` `agentOpen`).
- `POST pair` re-locks the agent routes (`markPair`) and is refused with
  `403 {"error":"pairing closed"}` after the first unlock; `POST done` saves the vault and opens
  the agent (`markDone`); `POST login` re-locks the agent for manual credential typing
  (`markLogin`) — all in `src/gate/state.mjs`, handlers in `src/gate/server.mjs`.
- Timers (`src/gate/timers.mjs`): TTL `ttlMin` (default 30) from gate start, idle `idleMin`
  (default 15) refreshed only by routes flagged `activity` (so `frame`/`status` polling never
  keeps the stack alive), unlock-window hard stop, and a periodic save every 5 minutes while
  unlocked.

The full route × state × role matrix is generated from the same route table and lives in
[docs/gate.md](gate.md#route-table); this document's statements follow that table. In short:
while `locked`, only `status`, `close` (agent) and `pair`, `unlock`, `unlock-vaultkey`, `lock`
(phone) pass the state gate — these are exactly the routes whose `states` include `"locked"`,
derived as `LOCKED_OK_ROUTES` / `PRE_UNLOCK_ROUTES` in `src/gate/routes.mjs`. While `unlocked`
with the agent still locked, all `agentOpen` routes answer `403 {"error":"locked"}`.

## Gate routes

Order follows `ROUTES` in `src/gate/routes.mjs`. Roles: **P** = phone token, **A** = agent
token, **P/A** = either. Handlers live in `src/gate/server.mjs` (and `src/gate/credential-access.mjs`
for the four `unsafe` routes); the HTTP plumbing is `src/gate/http.mjs`.

### GET /frame

Role P, unlocked only. Response: `200 image/jpeg` with headers `x-vw: 430`, `x-vh: 860`. The frame
source serves one screenshot at most once per 300 ms and never queues more than one in flight
(`src/gate/frames.mjs` `createFrameSource`). Any phone input that changes the page (`tap`, `type`,
`key`, `scroll`, `back`, `goto`) invalidates the cached frame, and a screenshot that started before
the input is not kept as the current one, so the picture asked for after an input shows its result.
Polling does not refresh the idle timer.

```
GET /<phoneToken>/frame   (while locked)  → 403 {"error":"locked"}
GET /<phoneToken>/frame   (unlocked)       → 200 image/jpeg, x-vw: 430, x-vh: 860, <jpeg-bytes>
```

### GET /status

Role P/A, works in every state, does not refresh idle. Response: always `200` JSON with exactly
these keys (`src/gate/state.mjs` `statusPayload`):

```json
// locked:
{"host":"","title":"","fp":null,"loggedIn":false,"captured":0,"taps":0,"state":"locked","doneCount":0,"doneAt":null,"agent":"locked","expiresAt":null,"vault":true,"sites":[]}
// unlocked, after Done (timestamps replaced):
{"host":"alpha.example.com","title":"Example page","fp":null,"loggedIn":true,"captured":0,"taps":1,"state":"unlocked","doneCount":1,"doneAt":"<iso-time>","agent":"open","expiresAt":"<iso-time>","vault":true,"sites":["alpha","beta"]}
```

Field notes: `host`/`title` are the current page (empty while locked); `fp` is the 8-hex
fingerprint hash or `null` (`src/vault/profile.mjs` `fpHash`); `agent` is `"open"` or `"locked"`
(`agentOpen`); `expiresAt` is the unlock-window hard stop while unlocked, else `null`; `vault`
tells whether `profile.vault` exists on disk; `sites` is the selected site id list. No secret,
key, cookie or token is ever part of this payload.

### GET /snap

Role A, requires agent open. Response: `200 image/jpeg` full-page screenshot.

```
GET /<agentToken>/snap   (locked / unlocked+agent-locked)  → 403 {"error":"locked"}
GET /<agentToken>/snap   (agent open)                         → 200 image/jpeg <jpeg-bytes>
```

### GET /text

Role A, requires agent open. Response: `200 {"url": ..., "text": ...}` — the current URL with
query and fragment stripped (`src/gate/engine/types.mjs` `queryless`) and the page text capped at
8000 chars (`src/gate/server.mjs` `handleText`).

```
GET /<agentToken>/text   (agent locked)  → 403 {"error":"locked"}
GET /<agentToken>/text                    → 200 {"url":"https://alpha.example.com/login","text":"Sign in to Alpha"}
```

### GET /probe

Role A, requires agent open. Geometry and focus metadata only — never a field value
(`src/gate/page.mjs` `probeInPage`). Response `200 {"active": ..., "inputs": [...]}`:

```json
{
  "active": { "tag": "INPUT", "type": "text", "ph": "Email", "filled": true },
  "inputs": [{ "tag": "INPUT", "type": "text", "ph": "Email", "rect": [10, 20, 100, 30] }]
}
```

`active` is `null` when nothing is focused; `inputs` lists at most 12 visible `input`/`button`
elements with `tag`, `type`, `ph` (placeholder/aria-label/innerText, ≤ 30 chars) and `rect`
`[x, y, w, h]`.

### POST /nav

Role A, requires agent open. Body `{"url": "<absolute https URL>"}`. The URL is checked against the
active navigation policy before the browser is touched (`src/gate/guard.mjs`
`evaluateNavigation`, policy rebuilt at every unlock in `src/gate/unlock.mjs`); a refused URL
answers `400 {"error":"host not allowed"}`. Success: `200 {"ok":1,"url":...}` with the resulting
URL query-stripped. A failed navigation is logged at debug and still answers 200 with the current
URL (`src/gate/server.mjs` `handleNav`).

```
POST /<agentToken>/nav {"url":"https://alpha.example.com/login"}      → 200 {"ok":1,"url":"https://alpha.example.com/login"}
POST /<agentToken>/nav {"url":"http://127.0.0.1:9341/"}               → 400 {"error":"host not allowed"}
POST /<agentToken>/nav (locked)                                       → 403 {"error":"locked"}
```

### POST /close

Role A, works in **every** state, does not refresh idle. Answers `200 {"ok":1}` and then shuts the
gate down orderly (save vault if unlocked, zero key material, close browser, close server —
`src/gate/lifecycle.mjs` `createShutdown`; `src/gate/server.mjs` handler `close`).

```
POST /<agentToken>/close   → 200 {"ok":1}   (then the port refuses connections)
```

### POST /click

Role A, requires agent open **and** `agent.input`. Body `{"text": "..."}` or `{"selector": "..."}`,
optional `exact` (boolean), `nth` (number). Neither alone → `400 {"error":"text or selector"}`.
The current page host must be allowed by the active policy, else `400 {"error":"host not
allowed"}`. Success: `200 {"ok":1,"url":...}`; a click that the engine cannot perform answers
`200 {"ok":0,"error":"<first line of engine error>"}` (`src/gate/server.mjs` `handleClick`). The
agent clicks but never submits forms on its own judgment.

```
POST /<agentToken>/click {"text":"Sign in"}   → 200 {"ok":1,"url":"https://alpha.example.com/login"}
POST /<agentToken>/click {}                    → 400 {"error":"text or selector"}
```

### POST /insert

Role A, requires agent open **and** `agent.input`. Body `{"text": "..."}` (1–6000 chars, optional
`selector`, `nth`, `clear`). Empty or over-long text → `400 {"error":"text"}`. Types real key
events with a small delay and never submits; the text is never echoed in the response or logged.
Success: `200 {"ok":1}` (`src/gate/server.mjs` `handleInsert`).

```
POST /<agentToken>/insert {"text":"agent-typed text"}   → 200 {"ok":1}
POST /<agentToken>/insert {"text":""}                 → 400 {"error":"text"}
```

### GET /cookies

Role A, requires agent open **and** `agent.unsafeCredentialAccess`. Returns the browser cookie list
filtered to the ONE scoped site (`startSite` if selected, else the first selected site) and its
family regexes — sibling sites of the window and third-party/IdP hosts are never included
(`src/gate/credential-access.mjs` `createCredentialAccess`).

```
GET /<agentToken>/cookies   → 200 [{"name":"sid","value":"fixture-value","domain":".example.com","path":"/","expires":4102444800,"httpOnly":true,"secure":true,"sameSite":"Lax"}]
```

### GET /storage

Role A, unsafe flag. Returns the current page's `localStorage`/`sessionStorage` only when the page
origin belongs to the scoped site, else `400 {"error":"host not allowed"}`
(`src/gate/page.mjs` `storageInPage`, scope check in `src/gate/credential-access.mjs`).

```
GET /<agentToken>/storage   → 200 {"origin":"https://alpha.example.com","local":{"theme":"dark"},"session":{"step":"1"}}
```

### GET /reqlog

Role A, unsafe flag. In-memory request log, at most 300 entries, never written to disk, cleared
at shutdown, recorded only while the agent is open. Entries carry metadata only — URL without
query, query-parameter NAMES, header NAMES, body KEYS; never header or body values
(`src/gate/credential-access.mjs` `MAX_REQLOG_ENTRIES`, `createCredentialAccess`). Optional query
params `?n=` (1..300, default 50) and `?grep=` (case-insensitive substring on the URL).

```
GET /<agentToken>/reqlog   → 200 [{"at":"<iso-time>","url":"https://alpha.example.com/api/session","queryKeys":["next"],"method":"GET","resourceType":"xhr","headerNames":["accept","cookie"],"bodyKeys":null}]
```

### POST /fetch

Role A, unsafe flag. Body `{"url": ..., "method"?: ..., "headers"?: {...}, "body"?: ...}`. The URL
must belong to the scoped site, else `400 {"error":"host not allowed"}`. The request is replayed
from inside the page with the page's own credentials (`credentials: "include"`,
`src/gate/page.mjs` `replayInPage`); the response body is capped at 20 KB.

```
POST /<agentToken>/fetch {"url":"https://alpha.example.com/api/session?next=%2Fhome","method":"GET"}
  → 200 {"status":200,"headers":{"content-type":"text/plain"},"body":"ok"}
POST /<agentToken>/fetch {"url":"https://beta.test/x"}   → 400 {"error":"host not allowed"}
```

### POST /tap

Role P, unlocked. Body `{"x": <number>, "y": <number>}` — absolute viewport coordinates
(`src/gate/page.mjs` `tapAt`). Counts as a real action for the idle timer and increments
`status.taps`. Response `200 {"ok":1}`.

```
POST /<phoneToken>/tap {"x":10,"y":20}   → 200 {"ok":1}     (locked: 403 {"error":"locked"})
```

### POST /type

Role P, unlocked. Body `{"text": "...", "enter"?: true}` — text capped at 200 chars, typed with
real key events (15 ms delay); `enter` additionally presses Enter. The text is never echoed or
logged. Response `200 {"ok":1}` (`src/gate/server.mjs` `handleType`).

```
POST /<phoneToken>/type {"text":"typed","enter":true}   → 200 {"ok":1}
```

### POST /key

Role P, unlocked. Body `{"key": "Enter"}` — one key press. Response `200 {"ok":1}`.

```
POST /<phoneToken>/key {"key":"Enter"}   → 200 {"ok":1}
```

### POST /scroll

Role P, unlocked. Body `{"dy": <number>, "x"?: <number>, "y"?: <number>}` (vertical scroll; `dx` is
fixed at 0). `x`/`y` is where the pointer is put (viewport pixels, clamped into 430 x 860, the centre
when missing or not a number) before the wheel turns: the wheel scrolls what is under the pointer, so
the finger position is the thing that scrolls (a feed, a dialog, a nested list). Response `200 {"ok":1}`.

```
POST /<phoneToken>/scroll {"dy":120}                  → 200 {"ok":1}   (pointer at the centre)
POST /<phoneToken>/scroll {"dy":120,"x":210,"y":640}  → 200 {"ok":1}
```

### POST /back

Role P, unlocked. Browser history back. Response `200 {"ok":1}`.

```
POST /<phoneToken>/back {}   → 200 {"ok":1}
```

### POST /goto

Role P, unlocked. Body `{"site": "<id>"}` — **only a site id from the boot site list that is also
selected**, never a free URL; anything else answers `400 {"error":"site"}`. The site's `loginUrl`
from the registry is navigated to (guard-checked first) (`src/gate/server.mjs` `handleGoto`).

```
POST /<phoneToken>/goto {"site":"alpha"}   → 200 {"ok":1}
POST /<phoneToken>/goto {"site":"nope"}    → 400 {"error":"site"}
```

### POST /done

Role P, unlocked. Saves the vault (merge, never losing unselected sites — `src/gate/lifecycle.mjs`
`createVaultSaver`, `src/vault` merge) and opens the agent routes (`markDone`). Response
`200 {"ok":1}`; `status` then shows `agent:"open"`, `doneCount` +1, `doneAt` set.

```
POST /<phoneToken>/done {}   → 200 {"ok":1}
```

### POST /login

Role P, unlocked. Manual-login mode: re-locks the agent routes without touching the unlock window
(`markLogin`). Response `200 {"ok":1}`; afterwards agent routes answer `403 {"error":"locked"}` again
until the next `done`.

```
POST /<phoneToken>/login {}                        → 200 {"ok":1}
GET  /<agentToken>/status   (after login)          → 200 ... "agent":"locked" ...
GET  /<agentToken>/text      (after login)          → 403 {"error":"locked"}
```

### POST /pair

Role P, both states. Re-locks the agent routes (`markPair`), clears the cached frame. After the
first unlock (or while an unlock is in flight) it is refused: `403 {"error":"pairing
closed"}`. Response `200 {"ok":1}`. The UI server calls this internally when issuing a phone session
(`src/ui/proxy.mjs` `pair`).

```
POST /<phoneToken>/pair {}    (locked)          → 200 {"ok":1}
POST /<phoneToken>/pair {}    (after unlock)    → 403 {"error":"pairing closed"}
```

### POST /unlock

Role P, both states on the wire but effectively only while locked (else `403 {"error":"no"}`).
Body `{"passphrase": "...", "sites": ["<id>", ...]}` — `sites` must be a subset of the boot site
list (`src/vault` `parseSites`). The gate derives the vault key from the passphrase (scrypt, AES-256-GCM,
AAD per blob kind), restores only the selected sites' cookies/origins into a fresh browser, and
commits the unlock (`src/gate/unlock.mjs`). **Every failure is the same**: `403 {"error":"no"}` —
wrong passphrase, wrong site list, missing vault, dead browser all look identical. Passphrase
bounds: 12–256 chars.

```
POST /<phoneToken>/unlock {"passphrase":"...","sites":["alpha","beta"]}   → 200 {"ok":1}
POST /<phoneToken>/unlock {"passphrase":"wrong-passphrase-123", ...}        → 403 {"error":"no"}
POST /<phoneToken>/unlock ...   (already unlocked)                          → 403 {"error":"no"}
```

### POST /unlock-vaultkey

Role P, same rules as `unlock`. Body `{"vaultKey": "<base64 of the 32-byte key>", "sites": [...]}`.
This is the passkey path: the UI server unwraps the vault key from `passkey.enc` and forwards only
the 32-byte key here (`src/ui/proxy.mjs` `forwardVaultKey`, `src/ui/passkey-routes.mjs`
`handlePasskeyUnlock`); the gate tries it directly against `profile.vault`
(`src/gate/unlock.mjs` `openVault`). Same generic `403 {"error":"no"}` on any failure.

```
POST /<phoneToken>/unlock-vaultkey {"vaultKey":"<base64 32-byte key>","sites":["alpha","beta"]}   → 200 {"ok":1}
POST /<phoneToken>/unlock-vaultkey {"vaultKey":"<wrong base64>", ...}                                → 403 {"error":"no"}
```

### POST /lock

Role P, both states, does not refresh idle. Answers `200 {"ok":1}` then shuts the gate down
orderly, saving the vault first when unlocked (`src/gate/server.mjs` handler `lock`,
`src/gate/lifecycle.mjs` `createShutdown`).

```
POST /<phoneToken>/lock {}   → 200 {"ok":1}
```

## Phone UI server routes

The UI server (`src/ui/server.mjs` `createUiServer`, router `src/ui/router.mjs` `createRouter`)
is the only component meant to be reachable from the phone. Everything below runs **after** the
per-request guards:

1. **Host allow-list** — the lowercased `Host` header must match `uiHosts` exactly
   (case-insensitive, port-aware; an entry without a port accepts the bare host or the host at the
   actual listen port). Failure: `421`. This is the DNS-rebinding guard (`src/ui/boot.mjs`
   `hostAllowed`).
2. **`Sec-Fetch-Site`** — when present it must be `same-origin` or `none`, else `403`
   (`src/ui/server.mjs`).
3. **URL shape** — origin-form only, at most 2048 chars (`MAX_URL_LENGTH`), no `//` prefix, no
   encoded separators (`%2f`, `%5c`, `%00`), no raw backslash; the route is the first path
   segment, extra segments are `404` (`src/ui/server.mjs` `parseTarget`).
4. **POST checks** — `Origin` must be exactly `https://<Host>` (the `http://<Host>` form only
   when `remote.mode === "none"`, the loopback case), then `Content-Type` must be
   `application/json`; failures `403` / `415` (`src/ui/http-helpers.mjs` `postCheckStatus`).
5. **Body cap** — at most 4096 bytes (`MAX_BODY_BYTES`), enforced for declared and chunked bodies;
   over-limit: `413` (`src/ui/http-helpers.mjs` `readBody`).
6. **Connection bounds** — `maxHeaderSize` 16 KiB, `maxHeadersCount` 100, `headersTimeout` 10 s,
   `requestTimeout` 20 s, `keepAliveTimeout` 5 s (`src/ui/server.mjs` `configureLimits`).

Every response — page, JSON, proxied frame, redirect, error — carries the mandatory headers
(`src/ui/security-headers.mjs` `SECURITY_HEADERS`):

```
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self';
  img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Cache-Control: no-store
```

**Session cookie.** Pairing (`GET /?k=<pairKey>`) mints the one session: `Set-Cookie: s=<48 hex
chars>; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=14400` (`src/ui/session.mjs`
`SESSION_COOKIE`, `sessionCookie`, `SESSION_MAX_AGE_SECONDS`). The value is 24 random bytes compared
constant-time over SHA-256 digests (`secretsEqual`); only one session exists at a time and a new
pairing replaces it. Pairing works `ui.maxPairings` times (default **1**, first pairing wins) within
`ui.pairWindowMin` minutes (default 15) of process start; a wrong key never consumes a use; every
successful pairing first calls the gate's `POST /<phoneToken>/pair` (re-locking the agent routes)
and only then issues the cookie (`src/ui/pairing.mjs` `createPairingManager`, `src/ui/router.mjs`
`pair`). A successful `unlock`/`passkey-unlock`, a proxied `done` with upstream 200, or a lockout burn
closes pairing permanently for the process.

**Proxying.** Only `GET /frame`, `GET /status` and `POST /tap|type|key|scroll|goto|back|done|login|lock`
are forwarded to the gate as `/<phoneToken>/<route>` (`PROXY_GET_ROUTES`, `PROXY_POST_ROUTES` in
`src/ui/router.mjs`; client in `src/ui/proxy.mjs` `createGateClient`, upstream always
`127.0.0.1:<gatePort>` with route literals from this repo). Only `content-type`, `x-vw`, `x-vh` are
relayed back (`src/ui/http-helpers.mjs` `relay`). A dead gate answers `502` text `upstream`. No other
gate route — in particular no agent route and no `pair`/`unlock-vaultkey` — is reachable through
the UI server: `GET /snap` with a valid session answers `404`.

### UI: GET /

Pairing link and page. With `?k=<pairKey>`: pairing as above — `302` to `/` with the `Set-Cookie`,
or `403` text `pair link expired or already used` (closed / expired / uses exhausted / wrong
key). With a valid session already: `302` to `/`. Without `k` and without a session: `403` text
`pair link required`. With a session and no `k`: `200 text/html` — the phone page rendered by the
page module (`renderPage({locale, siteLabels, doneRedirect, nonce})`, `src/ui/router.mjs`
`servePage`).

```
GET /?k=<pairKey>            → 302 location: /  set-cookie: s=<48-hex>; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=14400
GET /?k=<wrong>              → 403 "pair link expired or already used"
GET /  (no session)          → 403 "pair link required"
GET /  (session)             → 200 text/html <!doctype html>... (phone page)
```

### UI: GET /open

The only cookie-less route besides pairing. Answers only `{open, until}` (`src/ui/router.mjs`
`openRoute`): `open` is true when the gate reports `state == "unlocked"`; `until` is the gate's
`expiresAt` or `null`. A dead gate answers `{open:false, until:null}`. This is a deliberate presence
probe and reveals nothing else.

```
GET /open   (gate locked)     → 200 {"open":false,"until":null}
GET /open   (gate unlocked)   → 200 {"open":true,"until":"<iso-time>"}
```

### UI: GET /finish

Session required. After Done: `302` to the configured `doneRedirect` if it passes `safeRedirect`
(`src/ui/router.mjs` `safeRedirect` — parseable URL, ≤ 2048 chars, no userinfo, scheme not in the
forbidden set, which includes `javascript:`, `data:`, `file:`, `http:`, `blob:`, `about:` and
other executable/internal schemes), otherwise `200` with a neutral close-the-window page. The
config-level validator (`src/config-redirect.mjs` `validateRedirect`) additionally requires a
non-loopback, non-empty host, so `http://localhost...` and host-less values are rejected at load
time; custom app schemes (e.g. `myapp://done`) and `https://host/...` are allowed.

```
GET /finish   (doneRedirect null)              → 200 text/html <p>You can close this window.</p>
GET /finish   (doneRedirect "myapp://done")     → 302 location: myapp://done
```

### UI: GET /assets

Session required. Exact lookup in the page module's `assets` map (`src/ui/router.mjs` `serveAsset`);
unknown assets are `404`. Example: `GET /assets/page.js` → `200 text/javascript; charset=utf-8`.

### UI: GET /frame

Session required. Proxied to the gate's `GET /<phoneToken>/frame`; `content-type: image/jpeg`,
`x-vw`, `x-vh` are relayed. `200 image/jpeg <jpeg-bytes>`.

### UI: GET /status

Session required. Proxied to the gate's `status` — the full status JSON of
[GET /status](#get-status) (same fields, same meaning).

### UI: GET /mode

Session required. `200 {"enrolled": <bool>, "passkey": {...} | null}` (`src/ui/passkey-routes.mjs`
`handleMode`). `passkey` is `{credentialId, rpId, prfSalt}` — never the wrapped key or any secret.

```json
// before / after passkey removal:
{"enrolled":true,"passkey":null}
// with a passkey enrolled:
{"enrolled":true,"passkey":{"credentialId":"AbCdEfGhIjKlMnOpQrSt","rpId":"127.0.0.1","prfSalt":"<base64>"}}
```

### UI: GET /enroll

Session required. First-run enrollment probe: while neither `totp.enc` nor `profile.vault`
exists (and no lockout is active) it returns `200 {"secret": "<base32>", "uri": "otpauth://totp/tapin:session-vault?...&issuer=tapin"}`
(`src/ui/enroll.mjs` `handleEnrollGet`); the secret is generated once per process and lives in
memory only until the first valid code. Otherwise `404 {"error":"no"}` (already enrolled) or
`403 {"error":"no"}` (locked out).

```
GET /enroll   → 200 {"secret":"<base32-secret>","uri":"otpauth://totp/tapin:session-vault?secret=<base32-secret>&issuer=tapin&algorithm=SHA1&digits=6&period=30"}
```

### UI: POST /unlock

Session required, handled locally by the vault gate (`src/ui/vault-gate.mjs` `handleUnlock`), NOT
proxied as-is. Body `{"code": "<6 digits>", "passphrase": "...", "sites": ["<id>", ...]}`. Fixed
order: lockout check → shape check → decrypt `totp.enc` with the passphrase → verify the TOTP code
(current step ±1, replay-guarded against the persisted counter) → persist the new counter
**before** forwarding → call the gate's `POST /<phoneToken>/unlock` with `{passphrase, sites}`.
Success: `200 {"ok":1}` and pairing closes for good. Every failure — wrong code, wrong passphrase,
malformed body, dead gate — is the same `403 {"error":"no"}`, padded to 2500 ms from request start
(`PAD_MS`), and counts toward the lockout: three consecutive counted failures start the persistent
lockout (`lockout.json`) and burn the pairing (session cleared, server closed so the supervisor
stops the whole stack). Concurrent attempts while one is running are refused without counting
(`gateBusy`).

```
POST /unlock {"code":"<6 digits>","passphrase":"...","sites":["alpha","beta"]}   → 200 {"ok":1}
POST /unlock {"code":"000000", ...}                                               → 403 {"error":"no"}
```

### UI: POST /enroll

Session required, local. Body `{"code": "<6 digits>", "passphrase": "...", "passphrase2": "..."}`.
Passphrase policy (`src/ui/vault-input.mjs` `strongPass`): 20–256 chars, no whitespace, at least
three of lower/upper/digit/symbol. Weak or mismatched passphrase: `400 {"error":"weak"}` (not
counted as a failure). Wrong code: padded `403 {"error":"no"}` (counted). On success it writes
`totp.enc` and then an empty `profile.vault` (a failed profile write rolls the TOTP file back) and
answers `200 {"ok":1}`; store errors answer `500 {"error":"store"}` (`src/ui/enroll.mjs`
`handleEnrollPost`).

```
POST /enroll {"code":"<6 digits>","passphrase":"...","passphrase2":"..."}   → 200 {"ok":1}
```

### UI: POST /passkey-add

Session required, local. Body `{"code": "<6 digits>", "passphrase": "...", "credentialId": "...",
"rpId": "<request hostname>", "prfOutput": "<base64 ≥32 bytes>", "prfSalt": "<base64 ≥16 bytes>"}`
(`src/ui/passkey-routes.mjs` `handlePasskeyAdd`). Requires a **fresh TOTP code and the
passphrase** (both factors once) and an existing `profile.vault`; proves the passphrase opens the
vault, then wraps the 32-byte vault key under `HKDF-SHA256(prfOutput, prfSalt)` + AES-256-GCM and
writes `passkey.enc` (plain JSON by design). `rpId` must equal the request's hostname. Success
`200 {"ok":1}`; any failure is the padded `403 {"error":"no"}`.

```
POST /passkey-add {...}   → 200 {"ok":1}
```

### UI: POST /passkey-unlock

Session required, local. Body `{"prfOutput": "<base64>", "sites": [...], "counter"?: <number>}`.
Derives the wrapping key, unwraps the vault key and forwards ONLY
`{"vaultKey": "<base64>", "sites": [...]}` to the gate's `POST /<phoneToken>/unlock-vaultkey`
(`src/ui/passkey-routes.mjs` `handlePasskeyUnlock`, `src/ui/proxy.mjs` `forwardVaultKey`). A wrong
PRF is one generic padded `403 {"error":"no"}` with the same lockout accounting as a wrong code.
Success: `200 {"ok":1}` (and pairing closes). The assertion counter is recorded but advisory.

```
POST /passkey-unlock {"prfOutput":"<base64>","sites":["alpha","beta"],"counter":1}   → 200 {"ok":1}
```

### UI: POST /passkey-remove

Session required, local. Body `{"code": "<6 digits>", "passphrase": "..."}` — both factors,
replay-guarded — then deletes `passkey.enc` and its backup. Success `200 {"ok":1}`; failures the
padded `403 {"error":"no"}` (`src/ui/passkey-routes.mjs` `handlePasskeyRemove`).

```
POST /passkey-remove {"code":"<6 digits>","passphrase":"..."}   → 200 {"ok":1}
```

### UI: POST /tap

Session required. Proxied verbatim to the gate's `POST /<phoneToken>/tap` — see
[POST /tap](#post-tap). `200 {"ok":1}`.

### UI: POST /type

Session required. Proxied to the gate's `type` — see [POST /type](#post-type). `200 {"ok":1}`. The
typed text crosses the UI server but is never logged or echoed.

### UI: POST /key

Session required. Proxied to the gate's `key` — see [POST /key](#post-key). `200 {"ok":1}`.

### UI: POST /scroll

Session required. Proxied to the gate's `scroll` — see [POST /scroll](#post-scroll).
`200 {"ok":1}`.

### UI: POST /goto

Session required. Proxied to the gate's `goto` — see [POST /goto](#post-goto). `200 {"ok":1}` or
the gate's `400 {"error":"site"}`.

### UI: POST /back

Session required. Proxied to the gate's `back` — see [POST /back](#post-back). `200 {"ok":1}`.

### UI: POST /done

Session required. Proxied to the gate's `done` — see [POST /done](#post-done). On upstream `200` the
UI closes pairing for the rest of the process (`src/ui/router.mjs` `postRoute`).

```
POST /done {}   → 200 {"ok":1}     (then GET /?k=<pairKey> again → 403 "pair link expired or already used")
```

### UI: POST /login

Session required. Proxied to the gate's `login` — see [POST /login](#post-login). `200 {"ok":1}`.

### UI: POST /lock

Session required. Proxied to the gate's `lock` — see [POST /lock](#post-lock). `200 {"ok":1}`, then the
whole stack shuts down.

## Security-relevant behaviour (summary)

- Before the owner presses Done (or an unlock restores a saved session), the agent can call only
  `status` and `close`; every other agent route answers `403 {"error":"locked"}`. The phone role can
  never call agent routes and the agent can never call `pair`, `done`, `unlock*`, `lock` — all
  answer `404 {"error":"route"}`.
- `agent.input` gates `click`/`insert` (typing and clicking only — never form submission on the
  agent's own judgment); `agent.unsafeCredentialAccess` gates `cookies`/`storage`/`reqlog`/`fetch`,
  scoped to exactly ONE site, and is off by default with a startup warning banner.
- Secrets are never returned: `status` carries no secret; `insert`/`type` never echo the text;
  unlock failures are the single generic `403 {"error":"no"}`; `mode` never returns the wrapped key;
  `reqlog` carries names/keys only; `probe` never returns field values; `/open` returns two fields.
  Tokens ride only in the first path segment of gate URLs, never in headers, logs or error bodies.
- Navigation is guarded: `nav` and phone `goto` go through `evaluateNavigation`
  (`src/gate/guard.mjs`) — public HTTPS hosts only, no loopback/LAN/IP-literal/`file:`/tunnel
  hosts, main frame limited to the selected sites plus their SSO hosts; the engine installs the
  same policy as a real browser guard at launch.
- The UI server enforces the Host allow-list (421), `Sec-Fetch-Site`, exact `Origin` + JSON
  content type on POSTs (403/415), a 4096-byte body cap (413), connection bounds, and the CSP +
  `nosniff` + `no-referrer` + `no-store` header set on every response; the session cookie is
  `HttpOnly; Secure; SameSite=Strict`.
- Three consecutive failed vault-unlock attempts start a persistent lockout and burn the pairing,
  stopping the whole stack (I5). All local vault answers are padded to 2500 ms so failure kinds are
  indistinguishable.

## Not in v0.1

These route names from the pre-0.1 codebase are intentionally absent — each hard-coded one site's
API shapes or widened the attack surface, which is out of scope for a human-gate product:

- `apiget` — replaced for the owner who explicitly opts in by the scoped `fetch` route.
- `auth`, `headers`, `reqkeys`, `captures` — per-site request/API introspection.
- `index.jsonl` / `NNNN.json` capture files, `api_log.jsonl`, the request-header capture — on-disk
  capture side effects; the in-memory `reqlog` (metadata only) is the opt-in replacement.
- `GET /<phoneToken>/` — the in-gate phone page; the UI server serves the page instead.

## Boot protocol

Not part of this document. The supervisor spawns both children and writes one JSON boot line to
each child's stdin (secrets only there, never in argv/env); children answer on stdout with
`{"event":"ready","port":n}` and `{"event":"stopped","reason":...}`. See
[docs/supervisor.md](supervisor.md), [docs/gate.md](gate.md) and [docs/ui-server.md](ui-server.md).
