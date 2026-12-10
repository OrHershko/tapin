# Legacy HTTP API — ground truth from `legacy/`

This document is extracted verbatim from the legacy code (`legacy/remote_login.mjs`,
`legacy/remote_ui.mjs`, `legacy/remote_vault.mjs`, `legacy/remote_supervisor.mjs`).
Every fact carries a `legacy/<file>:<line>` citation; line numbers refer to the files
in this worktree's `legacy/` directory. Where the code contains a hard-coded personal
value (a specific site host, an app scheme), this document says "hard-coded …" and
cites the line instead of copying the value (PLAN §2.8: no personal data in the repo).

Two HTTP servers exist. Both bind to `127.0.0.1` only; the only intended exposure is
the UI server through a `tailscale serve` mapping created by the supervisor
(`legacy/remote_supervisor.mjs:96`).

| server                 | file                      | default port                                 | bind                                      | token(s)                                                                                                        |
| ---------------------- | ------------------------- | -------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| gate (browser control) | `legacy/remote_login.mjs` | 9340 (argv[3], `legacy/remote_login.mjs:37`) | 127.0.0.1 (`legacy/remote_login.mjs:625`) | agent token `TOKEN` (`legacy/remote_login.mjs:43`) and phone token `PHONE_TOKEN` (`legacy/remote_login.mjs:47`) |
| phone UI               | `legacy/remote_ui.mjs`    | 9341 (`legacy/remote_ui.mjs:27`)             | 127.0.0.1 (`legacy/remote_ui.mjs:609`)    | session cookie `s` set from pairing key `?k=`                                                                   |

The supervisor (`legacy/remote_supervisor.mjs`) requires `REMOTE_LOGIN_TOKEN`
(24–64 hex chars, else exit 2 — `legacy/remote_supervisor.mjs:19,25`), generates
`PHONE_TOKEN` and `PAIR_KEY` itself (18 random bytes hex each —
`legacy/remote_supervisor.mjs:36-37`), and passes them to the children by env only
(`legacy/remote_supervisor.mjs:83-89`).

## 1. Auth model of the gate server (`remote_login.mjs`)

- URL shape: `/<token>/<route>`; the token is the first path segment, the route the
  second (`legacy/remote_login.mjs:411-415`).
- Token check: `tokEq` compares with a length check + `crypto.timingSafeEqual`
  (`legacy/remote_login.mjs:276`). `phone = tokEq(parts[0], PHONE_TOKEN)`,
  `agent = tokEq(parts[0], TOKEN)` (`legacy/remote_login.mjs:413`). Unknown token →
  `404` body `not found` as `text/plain` (`legacy/remote_login.mjs:414`).
- Token formats: `REMOTE_LOGIN_TOKEN` is honoured only if it matches
  `/^[0-9a-f]{24,64}$/`, otherwise a random 18-byte hex token is generated and printed
  on the `READY` stdout line — but only when the caller did not choose it
  (`legacy/remote_login.mjs:43,627`). `PHONE_TOKEN` if set and malformed → the process
  exits 1 ("refusing to merge the roles"); if unset, `PHONE_TOKEN = TOKEN` and both
  roles collapse into one (standalone mode) (`legacy/remote_login.mjs:46-47`).
- In vault mode (`VAULT_DIR` set) the two tokens must differ, else exit 2
  (`legacy/remote_login.mjs:61`), so the agent can never call `unlock`.
- Roles and route sets:
  - `PHONE_ROUTES = {"", frame, tap, type, key, scroll, goto, back, done, login, pair, unlock, unlock-vaultkey, lock}` (`legacy/remote_login.mjs:277`)
  - `AGENT_ROUTES = {snap, text, probe, auth, headers, reqkeys, captures, nav, apiget, close}` plus, only when `DEV` is on, `{click, insert, cookies, storage, reqlog, fetch}` (`legacy/remote_login.mjs:283`)
  - `status` is callable by either role (`legacy/remote_login.mjs:416`)
  - `DEV = process.env.DEV_MODE !== "0"` — **DEV is ON by default**; `DEV_MODE=0`
    removes the six extra agent routes (`legacy/remote_login.mjs:282-283`). Routes marked
    `[DEV]` below exist only under that flag.

### 1.1 The route gates (checked in this order on every request, `legacy/remote_login.mjs:409-422`)

1. **Route-set gate** (`legacy/remote_login.mjs:416`): the request must be
   `route === "status"`, or `phone && PHONE_ROUTES.has(route)`, or
   `agent && AGENT_ROUTES.has(route)`; otherwise `404 {"error":"route"}`.
2. **Agent locked gate** (`legacy/remote_login.mjs:418`): if `agent && !phone` and the route
   is not `status` or `close` and `agentOpen()` is false →
   `403 {"error": "locked"}` in vault mode, `403 {"error":"the user has not pressed done yet"}`
   in legacy mode. `agentOpen()` = `state === "unlocked" && agentGate` in vault mode,
   `loggedIn` otherwise (`legacy/remote_login.mjs:295`).
3. **Phone locked gate** (`legacy/remote_login.mjs:419`): in vault mode, if `phone` and
   `state !== "unlocked"` and route ≠ `status` and route ∉ `PHONE_LOCKED_OK` →
   `403 {"error":"locked"}`. `PHONE_LOCKED_OK = {"", pair, unlock, unlock-vaultkey, lock}`
   (`legacy/remote_login.mjs:279`).
4. **Pre-unlock (no browser) gate** (`legacy/remote_login.mjs:421`): while locked there is no
   `page`; only `status, pair, unlock, unlock-vaultkey, lock, close, ""` may run,
   everything else → `403 {"error":"locked"}`.

After the gates, every request except `frame` and `status` refreshes `lastAuth`
(idle timer; polling must not keep the stack alive) (`legacy/remote_login.mjs:422`,
timer at `legacy/remote_login.mjs:364-366`).

### 1.2 Common request/response handling

- `send()` sets `content-type` + `cache-control: no-store` on every response
  (`legacy/remote_login.mjs:275`). JSON bodies are `JSON.stringify`ed.
- Non-GET on a GET-only route → `405 {"error":"method"}` (`legacy/remote_login.mjs:478`);
  POST on a GET-only route falls through to `404 {"error":"route"}`
  (`legacy/remote_login.mjs:622`).
- POST body: parsed by `readJson`; > 20000 chars → `null` → `413 {"error":"body too large"}`
  (`legacy/remote_login.mjs:269-274,480`); invalid/empty JSON → `{}` (`legacy/remote_login.mjs:272`).
- Any uncaught error → `500 {"error":"<message, max 120 chars>"}`
  (`legacy/remote_login.mjs:623`).
- All browser operations are serialised through a promise chain `run()`
  (`legacy/remote_login.mjs:267-268`).

### 1.3 State machine of the gate

- Vault mode (`VAULT_DIR` set, `legacy/remote_login.mjs:56`): `state` starts `"locked"`
  (`legacy/remote_login.mjs:70`). `POST unlock`/`unlock-vaultkey` moves it to `"unlocked"`,
  sets `agentGate = (restored cookie count > 0)`, `doneOnce = true`, and starts a hard
  stop timer `UNLOCK_MIN` (clamped 5..240, default 30) minutes
  (`legacy/remote_login.mjs:67,600-602`). `POST pair` resets to `"locked"` and clears
  cookies (`legacy/remote_login.mjs:553-556`). `POST done` sets `agentGate = true`
  (`legacy/remote_login.mjs:612-616`). `POST login` clears `agentGate` again
  (`legacy/remote_login.mjs:617-620`).
- Legacy mode (no `VAULT_DIR`): no vault states; `loggedIn` is the agent gate
  (`legacy/remote_login.mjs:295`), set by `done`, reset by `pair`
  (`legacy/remote_login.mjs:554-555,614`).
- `UNLOCK_MIN` expiry, TTL (`TTL_MIN`, default 240 min standalone,
  `legacy/remote_login.mjs:38,360`), idle (`IDLE_MIN`, default 15 min, 0 disables,
  `legacy/remote_login.mjs:364-366`) and `lock`/`close` all funnel into `shutdown()`
  (`legacy/remote_login.mjs:351-358`): save vault first, zero the in-memory key
  (`vkey.fill(0)`), delete `dev_log.jsonl`, close the browser, exit 0 after 300 ms.

## 2. Gate routes — `remote_login.mjs` (port 9340)

Roles: **P** = phone token, **A** = agent token. "Locked" = vault mode before a
successful `unlock`; "open" = `agentOpen()` true (done pressed, or a saved session
was restored at unlock). In legacy mode the agent column reads "pre-done / post-done".

### 2.1 `GET /<token>/` (route `""`) — P

200 `text/html`: the legacy in-gate phone page (`ui()`, `legacy/remote_login.mjs:370-408`).
Allowed even while locked (`PHONE_LOCKED_OK` contains `""`, `legacy/remote_login.mjs:279,421`;
handler at `legacy/remote_login.mjs:423`). No side effects.

### 2.2 `GET /<token>/frame` — P

200 `image/jpeg` with headers `x-vw: 430`, `x-vh: 860`, `cache-control: no-store`
(`legacy/remote_login.mjs:424-427`). Screenshot via `getFrame()`: 300 ms buffer reuse, at
most one in flight, jpeg quality 60, timeout 8000 ms (`legacy/remote_login.mjs:286-293`).
While locked → 403 `{"error":"locked"}` (gates 3/4, `legacy/remote_login.mjs:419,421`).
Does not refresh the idle timer (`legacy/remote_login.mjs:422`).

### 2.3 `GET /<token>/snap` — A

200 `image/jpeg`, quality 70, timeout 8000, through `run()` (`legacy/remote_login.mjs:428-430`).
403 until open (gate 2, `legacy/remote_login.mjs:418`). Side effect: none (screenshot stays in memory).

### 2.4 `GET /<token>/status` — P and A, all states

200 JSON (`legacy/remote_login.mjs:432-438`):

```json
{
  "host": "<current page hostname>",
  "title": "<title, max 40 chars>",
  "fp": "<8-hex fingerprint hash or null>",
  "loggedIn": false,
  "captured": 0,
  "taps": 0,
  "state": "locked|unlocked",
  "doneCount": 0,
  "doneAt": null,
  "agent": "open|locked",
  "expiresAt": "<ISO or null; only vault+unlocked>",
  "vault": true,
  "sites": ["<selected site keys>"]
}
```

In legacy mode `state` is `"unlocked"` iff `loggedIn`, else `"locked"`
(`legacy/remote_login.mjs:434`). Allowed while locked (gate 4 exempts `status`,
`legacy/remote_login.mjs:421`); does not refresh idle (`legacy/remote_login.mjs:422`).

### 2.5 `GET /<token>/text` — A

200 `{"url": "<current url without query>", "text": "<body innerText, max 8000 chars>"}`
(`legacy/remote_login.mjs:439-441`). 403 until open.

### 2.6 `GET /<token>/probe` — A

200 geometry/focus only, never field values (`legacy/remote_login.mjs:443-450`):
`{"active": {"tag","type","ph"(≤40),"filled"}, "inputs": [≤12 × {"tag","type","ph"(≤30),"rect":[x,y,w,h]}]}`.

### 2.7 `GET /<token>/auth` — A

200 names/metadata only, never values (`legacy/remote_login.mjs:451-463`):
`{"cookies": [{"name","domain","path","httpOnly","secure","sameSite","expires"(ISO|"session"),"session","len"}], "storage": {"local":[{"k","len"}],"session":[...]}, "authHeaders": ["≤10 header names"]}`.

### 2.8 `GET /<token>/cookies` — A, `[DEV]`

200 array of **full cookie objects (including values)** filtered to the dev scope:
in vault mode only the family of `agentSite()` (`START_SITE` if selected, else first
selected — `legacy/remote_login.mjs:73-74`); in legacy mode `familyHostOk(ACTIVE_HOSTS)`
(`legacy/remote_login.mjs:464-465,76`). 403 until open; route absent when `DEV_MODE=0`
(`legacy/remote_login.mjs:282-283`).

### 2.9 `GET /<token>/storage` — A, `[DEV]`

200 `{"origin","local":{k:v},"session":{k:v}}` of the current page, only if
`okHost(origin) && devUrlOk(origin)`, else 400 `{"error":"host not allowed"}`
(`legacy/remote_login.mjs:467-470`).

### 2.10 `GET /<token>/reqlog?n=&grep=` — A, `[DEV]`

200 array of up to `n` (default 50, max 300) entries from the 300-entry in-memory ring
buffer, filtered by `devUrlOk`; `grep` is a lowercased substring match on the URL
(`legacy/remote_login.mjs:471-474`). Entries contain full request/response headers and
bodies of the dev-scope site (`legacy/remote_login.mjs:224-235`); the same entries are
appended to `dev_log.jsonl` in OUT (`legacy/remote_login.mjs:234`), deleted at shutdown
(`legacy/remote_login.mjs:356`).

### 2.11 `GET /<token>/headers` — A

200 `{"names": [...]}` — sorted names of interesting request headers observed so far
(`legacy/remote_login.mjs:475`; collected at `legacy/remote_login.mjs:240`).

### 2.12 `GET /<token>/reqkeys` — A

200 `[{"url": "<path after /api/>", "hdrs": <count>}]` — keys of `reqHdrs`, the
per-URL request headers captured for one hard-coded API origin with
`cookie`/`set-cookie`/`content-length`/`host`/pseudo-headers stripped
(`legacy/remote_login.mjs:476,242-244`).

### 2.13 `GET /<token>/captures` — A

200 `text/plain`: the raw contents of `index.jsonl` in OUT (or empty string if the
file does not exist) (`legacy/remote_login.mjs:477,41`). Index entries keep only
`{n, m, s, len, url (query stripped, ≤300 chars), qs (query-param NAMES), postKeys (body KEYS)}`
(`legacy/remote_login.mjs:261`).

### 2.14 `POST /<token>/tap` — P

Request `{"x": number, "y": number}` → `page.mouse.click(+x, +y)`; increments `taps`.
200 `{"ok":1}` (`legacy/remote_login.mjs:481`). Locked → 403.

### 2.15 `POST /<token>/type` — P

Request `{"text": string (sliced to 200 chars), "enter"?: bool}` →
`keyboard.type(text, {delay:15})`, then `Enter` if `enter`. 200 `{"ok":1}`
(`legacy/remote_login.mjs:482-486`). The text is never echoed, logged or written to disk
(comment + handler, `legacy/remote_login.mjs:486`).

### 2.16 `POST /<token>/key` — P

Request `{"key": string}` → `keyboard.press(key)`. 200 `{"ok":1}` (`legacy/remote_login.mjs:487`).

### 2.17 `POST /<token>/scroll` — P

Request `{"dy": number}` → `mouse.wheel(0, +dy || 0)`. 200 `{"ok":1}` (`legacy/remote_login.mjs:488`).

### 2.18 `POST /<token>/back` — P

`page.goBack({waitUntil:"domcontentloaded", timeout:15000})`, errors swallowed.
200 `{"ok":1}` (`legacy/remote_login.mjs:518-520`).

### 2.19 `POST /<token>/goto` — P

Request `{"site": string}`. The site must be a key of the hard-coded `SITES` map
(login URLs, `legacy/remote_login.mjs:49`) and, in vault mode, in the current `SELECTED`
(`legacy/remote_login.mjs:119-123`); otherwise 400 `{"error":"site"}`. Navigates to
`SITES[site]` (domcontentloaded, 30 s, errors swallowed). 200 `{"ok":1}`
(`legacy/remote_login.mjs:521-525`).

### 2.20 `POST /<token>/nav` — A

Request `{"url": string}`. Must pass `okHost` (https + hostname matches
`ACTIVE_HOSTS`, `legacy/remote_login.mjs:66`) else 400 `{"error":"host not allowed"}`.
`page.goto(url, {domcontentloaded, 30s})`, errors swallowed.
200 `{"ok":1, "url": "<current url without query>"}` (`legacy/remote_login.mjs:526-529`).
403 until open. The navigation guard (§ threat-model) still judges the target.

### 2.21 `POST /<token>/apiget` — A

Request `{"url": string}`. Behaviour (`legacy/remote_login.mjs:530-551`):

- unparseable URL → 400 `{"error":"bad url"}` (`legacy/remote_login.mjs:531`);
- the URL must have exactly one hard-coded API origin, no username/password, and a
  pathname matching a fixed read-only endpoint regex (dot-segments are resolved by
  `URL`, so `/../` and `%2e%2e` cannot climb out) — else
  400 `{"error":"read-only whitelist"}` (`legacy/remote_login.mjs:533-535`);
- needs a previously captured API request carrying an `organizationid` header, else
  409 `{"error":"no api request captured yet: open any page first"}`
  (`legacy/remote_login.mjs:537-538`);
- performs the fetch **inside the page** with `credentials:"include"` and headers
  `{accept, organizationid, native?}` taken from the captured request
  (`legacy/remote_login.mjs:539-545`);
- 200 `{"status": <http status>, "len": <body length>, "saved": "<NNNN.json>" | null}` —
  the response body is never echoed to the caller; it is written to `NNNN.json` in OUT
  only if status 200, length > 400 and the body is not token-/PII-shaped
  (`legacy/remote_login.mjs:546-548`).

### 2.22 `POST /<token>/pair` — P

If `doneOnce || unlocking` → 403 `{"error":"pairing closed"}` (`legacy/remote_login.mjs:554`).
Otherwise `pairGen++`, `loggedIn=false`, `agentGate=false`, `state="locked"`, and in
vault mode `ctx.clearCookies()`; logs `new pairing: agent routes locked`;
200 `{"ok":1}` (`legacy/remote_login.mjs:553-559`). Called by the UI server on every pairing
(`legacy/remote_ui.mjs:552`). Note: a successful `unlock` sets `doneOnce=true`
(`legacy/remote_login.mjs:600`), so in vault mode `pair` works only before the first unlock.

### 2.23 `POST /<token>/unlock` and `POST /<token>/unlock-vaultkey` — P

Vault mode only; the TOTP/passphrase check happens in the UI server first
(`legacy/remote_ui.mjs:130-150`). Request:

- `unlock`: `{"passphrase": string 12..256 chars, "sites"?: string[]}`
- `unlock-vaultkey`: `{"vaultKey": "<base64 of exactly 32 bytes>", "sites"?: string[]}`
- `sites`: absent = all known keys; else unique known keys, at least one
  (`parseSites`, `legacy/remote_vault.mjs:231-237`); invalid → 403 `{"error":"no"}`
  (`legacy/remote_login.mjs:564`).

Behaviour (`legacy/remote_login.mjs:560-609`): every failure is the same
403 `{"error":"no"}`. In order: vault mode required and `state === "locked"` and not
already unlocking (`legacy/remote_login.mjs:563`); `profile.vault` must exist — never unlock
without one, no silent re-keying (`legacy/remote_login.mjs:566`); decrypt the vault with the
raw key (`decryptVaultWithRawKey`) or the passphrase (`decryptVaultWithKey`,
`legacy/remote_vault.mjs:47-60,155-166`) (`legacy/remote_login.mjs:582-583`); the secrets are nulled
in the request body and only the derived key is kept (`legacy/remote_login.mjs:585`);
`setSelection(sites)` sets `SELECTED`/`ACTIVE_HOSTS`/`SSO_HOSTS` for this window
(`legacy/remote_login.mjs:119-123,587`); the browser is launched here (locked mode has no
browser) with the vault's fingerprint if it passes `validFingerprint`
(`legacy/remote_login.mjs:589-590,300-309`); `loadState` applies only cookies/origins of the
selected families (`legacy/remote_login.mjs:593,338-349`); if a pairing happened meanwhile
the unlock aborts and drops the browser (`legacy/remote_login.mjs:594-596`); then
`vkey/vsalt` are committed, `baseState` = the full decrypted state (for merge-on-save),
`state="unlocked"`, `agentGate = loggedIn = (restored cookies > 0)`, `doneOnce=true`,
`expiresAt = now + UNLOCK_MS` with a hard-stop `shutdown` timer
(`legacy/remote_login.mjs:597-602`); finally the landing page (`START_SITE` if selected, else
first selected) is navigated to **and awaited** before answering
(`legacy/remote_login.mjs:605-606`). Success: 200 `{"ok":1}`.
A failed/aborted unlock leaves no browser behind (`dropBrowser`,
`legacy/remote_login.mjs:311-316,608`).

### 2.24 `POST /<token>/lock` — P

200 `{"ok":1}`, then `shutdown("lock requested")` — saves the vault first if unlocked
(`legacy/remote_login.mjs:611,351-358`). Works in every state (gates exempt `lock`,
`legacy/remote_login.mjs:419,421`).

### 2.25 `POST /<token>/done` — P

Vault mode: requires `state==="unlocked"` else 403 `{"error":"locked"}`; then
`await saveVault()` (merge + atomic encrypted write, `legacy/remote_login.mjs:320-336`).
Sets `agentGate=true, loggedIn=true, doneOnce=true, doneCount++, doneAt=<ISO>`;
logs `user marked logged-in`; 200 `{"ok":1}` (`legacy/remote_login.mjs:612-616`).

### 2.26 `POST /<token>/login` — P

Vault mode only: requires `state==="unlocked"` else 403 `{"error":"locked"}`
(in legacy mode always 403). Sets `agentGate=false, loggedIn=false`
("manual login: agent routes locked"); 200 `{"ok":1}` (`legacy/remote_login.mjs:617-620`).

### 2.27 `POST /<token>/close` — A

200 `{"ok":1}`, then `shutdown("close requested")` (`legacy/remote_login.mjs:621-622`).
Explicitly exempt from the agent locked gate, so it works while locked
(`legacy/remote_login.mjs:418,421`). Phone role cannot call it (not in `PHONE_ROUTES`,
`legacy/remote_login.mjs:277,416`).

### 2.28 `POST /<token>/click` — A, `[DEV]`

Request `{"text"? , "selector"?, "exact"?, "nth"?}`. Neither text nor selector →
400 `{"error":"text or selector"}`; page host not in `okHost` →
400 `{"error":"page host not allowed"}` (`legacy/remote_login.mjs:491-493`). Clicks by visible
text or CSS selector (nth, timeout 8000). 200 `{"ok":1,"url":...}` or
`{"ok":0,"error":"<first line, ≤200 chars>"}` (`legacy/remote_login.mjs:489-497`).

### 2.29 `POST /<token>/insert` — A, `[DEV]`

Request `{"text": string 1..6000 chars, "selector"?, "nth"?, "clear"?}`.
Invalid text → 400 `{"error":"text"}`; host check as `click` →
400 `{"error":"page host not allowed"}` (`legacy/remote_login.mjs:500-503`). Optionally focuses
the element, optionally clears it (`Control+A`+`Backspace`), then real key events
`keyboard.type(text, {delay:4})` — never submits on its own. 200 `{"ok":1}` or
`{"ok":0,"error":...}`; the text is never echoed back (`legacy/remote_login.mjs:498-509`).

### 2.30 `POST /<token>/fetch` — A, `[DEV]`

Request `{"url", "method"? (default GET), "headers"?, "body"? (string or JSON)}`.
`!okHost(url) || !devUrlOk(url)` → 400 `{"error":"host not allowed"}`
(`legacy/remote_login.mjs:511`). Replays the request from inside the page with
`credentials:"include"` (the page's own cookies/origin/CORS). 200
`{"status", "headers", "body" (≤50000 chars)}` or `{"error":...}`
(`legacy/remote_login.mjs:510-517`).

### 2.31 Capture side effects (response listener, not a route)

A `page.on("response")` handler writes captures to OUT (`legacy/remote_login.mjs:237-263`):
nothing is captured while `!loggedIn` (`legacy/remote_login.mjs:249`); URLs matching
`SKIP_URL` (auth/login/token/… substrings, `legacy/remote_login.mjs:79`) are skipped; only
`content-type` containing `json`; request postData matching `SENSITIVE_BODY`
(`legacy/remote_login.mjs:80`) is skipped; bodies < 150 bytes dropped; token-shaped or
PII-shaped bodies (`TOKENISH`/`hasPii`, `legacy/remote_login.mjs:82-88`) dropped. Survivors are
written as `NNNN.json` and indexed in `index.jsonl` with names only
(`legacy/remote_login.mjs:254-261`). A second listener records the _shape_ (method, path,
query/header/body key names, status, response key names, length; only a numeric id
value) of API calls to one hard-coded site host into `api_log.jsonl`
(`legacy/remote_login.mjs:208-222`). A third listener (`[DEV]` only) appends full
request/response detail of the dev-scope site to `dev_log.jsonl`
(`legacy/remote_login.mjs:224-235`).

### 2.32 Route × state matrix — gate server

Vault mode columns: **L** = locked (no browser), **U** = unlocked but agent shut
(no restored session, no `done` yet), **O** = agent open (`done` pressed or session
restored at unlock). Legacy mode: **pre**/**post** = before/after `done`.

| route                                               | role | L               | U                                             | O                          | legacy pre            | legacy post          |
| --------------------------------------------------- | ---- | --------------- | --------------------------------------------- | -------------------------- | --------------------- | -------------------- |
| `GET ""`                                            | P    | 200             | 200                                           | 200                        | 200                   | 200                  |
| `GET frame`                                         | P    | 403 `locked`    | 200                                           | 200                        | 403*                  | 200                  |
| `GET status`                                        | P/A  | 200             | 200                                           | 200                        | 200                   | 200                  |
| `GET snap/text/probe/auth/headers/reqkeys/captures` | A    | 403 `locked`    | 403 `locked`                                  | 200                        | 403 `…done…`          | 200                  |
| `GET cookies/storage/reqlog` `[DEV]`                | A    | 403 `locked`    | 403 `locked`                                  | 200                        | 403                   | 200                  |
| `POST tap/type/key/scroll/back/goto`                | P    | 403 `locked`    | 200                                           | 200                        | 403*                  | 200                  |
| `POST done`                                         | P    | 403 `locked`    | 200 (saves vault)                             | 200                        | 200 (opens the agent) | 200                  |
| `POST login`                                        | P    | 403 `locked`    | 200 (re-locks agent)                          | 200                        | 403 `locked`          | 403 `locked`         |
| `POST pair`                                         | P    | 200 (re-locks)  | 403 `pairing closed` (doneOnce set at unlock) | 403 `pairing closed`       | 200                   | 403 `pairing closed` |
| `POST unlock`, `POST unlock-vaultkey`               | P    | 200 or 403 `no` | 403 `no`                                      | 403 `no`                   | 403 `no`              | 403 `no`             |
| `POST lock`                                         | P    | 200 + shutdown  | 200 + shutdown                                | 200 + shutdown             | 200 + shutdown        | 200 + shutdown       |
| `POST nav`, `POST apiget`                           | A    | 403 `locked`    | 403 `locked`                                  | 200/400/409 per §2.20–2.21 | 403 `…done…`          | 200/400/409          |
| `POST click/insert/fetch` `[DEV]`                   | A    | 403 `locked`    | 403 `locked`                                  | 200/400                    | 403                   | 200/400              |
| `POST close`                                        | A    | 200 + shutdown  | 200 + shutdown                                | 200 + shutdown             | 200 + shutdown        | 200 + shutdown       |

Phone routes are never gated by `loggedIn`/`agentGate` in legacy mode: the locked gates
at `legacy/remote_login.mjs:418-419` apply to the agent role (gate 2) and, in vault mode only,
to the phone role (gate 3). So in legacy mode `frame`, `tap`, … answer 200 even
pre-done; only agent routes get 403 `{"error":"the user has not pressed done yet"}`
(`legacy/remote_login.mjs:418`).

## 3. UI server routes — `remote_ui.mjs` (port 9341)

This server is the only component meant to be exposed (via `tailscale serve`).
It serves the phone page and proxies **only** the phone allow-list to the gate;
`unlock`/`enroll`/`passkey-*` are handled locally (the vault gate).

### 3.1 Per-request checks (before any routing, `legacy/remote_ui.mjs:535-542`)

- `Host` header (lowercased, **including the port**) must be in the `UI_HOSTS` set,
  else `421` (DNS-rebinding guard) (`legacy/remote_ui.mjs:537-538`; `UI_HOSTS` built by the
  supervisor at `legacy/remote_supervisor.mjs:50`).
- If `Sec-Fetch-Site` is present it must be `same-origin` or `none`, else `403`
  (`legacy/remote_ui.mjs:539-540`).
- The route is the first path segment; `""` = root (`legacy/remote_ui.mjs:542`).

### 3.2 `GET /?k=<PAIR_KEY>` — none (pairing)

`GET /` without `k`: if a valid session cookie exists → the page (§3.3); else
403 text `pair link required` (`legacy/remote_ui.mjs:567`). `POST /` → 405 (`legacy/remote_ui.mjs:545`).

With `k` (`legacy/remote_ui.mjs:546-566`):

- already paired → 302 `/` (`legacy/remote_ui.mjs:548`);
- otherwise requires all of: not `pairingClosed`, `now - T0 < PAIR_WINDOW_MS`
  (`PAIR_WINDOW_MIN`, default 15 min from process start), `pairings < MAX_PAIRINGS`
  (`MAX_PAIRINGS` env, **default 1 — first pairing wins**), and constant-time
  `eq(k, PAIR_KEY)` (`legacy/remote_ui.mjs:48-49,51,549`). `PAIR_KEY` must be 24–64 hex or
  the process exits 2 (`legacy/remote_ui.mjs:25,29`);
- the pairing count is incremented **before** the upstream call, so concurrent
  requests cannot exceed `MAX_PAIRINGS` (`legacy/remote_ui.mjs:550`);
- the server first POSTs `/{PHONE}/pair` to the gate over loopback — every pairing
  re-locks the agent routes; if that fails (or pairing got closed meanwhile) the count
  is rolled back and the answer is 403 `pair link expired or already used`
  (`legacy/remote_ui.mjs:552-554`);
- on success a new session is minted: `SESS = crypto.randomBytes(24).toString("hex")`,
  replacing any previous session, and the answer is
  `302 Location: /` with
  `Set-Cookie: s=<48 hex>; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=14400`
  (`legacy/remote_ui.mjs:555-558`). The cookie is persistent (4 h cap) so the companion app
  can reopen without a new link; the server-side `SESS` dies with the process
  (comment, `legacy/remote_ui.mjs:557`);
- wrong key / expired window / used up → 403 `pair link expired or already used`,
  and a wrong key never consumes a pairing (`legacy/remote_ui.mjs:564-565`);
- upstream unreachable → 502 `upstream` (`legacy/remote_ui.mjs:560`).

After a successful `POST done` is proxied (200), `pairingClosed = true` — no new
pairing ever again in this process (`legacy/remote_ui.mjs:605`).

### 3.3 `GET /` — paired session required

200 `text/html`: the phone page `UI` (inline HTML+JS template, `legacy/remote_ui.mjs:281-533`)
with headers `cache-control: no-store`, `x-content-type-options: nosniff`,
`referrer-policy: no-referrer`, and
`Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`
(`legacy/remote_ui.mjs:568-570,54`).

### 3.4 `GET /open` — none (presence probe)

No session cookie needed (checked before the session gate, `legacy/remote_ui.mjs:575` vs
`legacy/remote_ui.mjs:584`); the Host check still applies. Proxies the gate's `/status` over
loopback and answers 200 `{"open": <state=="unlocked">, "until": <expiresAt|null>}` —
nothing else (no host/title/sites) (`legacy/remote_ui.mjs:575-583`).

### 3.5 `GET /finish` — paired session required

302 `Location: <hard-coded companion-app URL scheme>` (one app-specific scheme,
`legacy/remote_ui.mjs:586`) — bounces the in-app browser view after Done. Without a session
→ 403 (`legacy/remote_ui.mjs:584`).

### 3.6 `GET /frame`, `GET /status` — paired session; proxied

Forwarded to the gate as `GET /<PHONE_TOKEN>/<route>` over `127.0.0.1:UPSTREAM_PORT`;
only `content-type`, `x-vw`, `x-vh` are taken from the upstream response, plus
`cache-control: no-store` and `x-content-type-options: nosniff` are set
(`legacy/remote_ui.mjs:587,56-69`). Upstream error → 502 `upstream` (`legacy/remote_ui.mjs:66`).

### 3.7 `GET /mode` — paired session

200 `{"enrolled": <totp.enc exists>, "passkey": {"credentialId","rpId","prfSalt"} | null}`
— never the wrapped key (`legacy/remote_ui.mjs:588-591,95`).

### 3.8 `GET /enroll` — paired session

- 404 `{"error":"no"}` if enrollment is closed (either `totp.enc` or `profile.vault`
  exists — a deleted `totp.enc` must not silently replace the vault)
  (`legacy/remote_ui.mjs:592,250-251,156`);
- 403 `{"error":"no"}` while locked out (`legacy/remote_ui.mjs:252`);
- else 200 `{"secret": "<base32, 32 chars>", "uri": "otpauth://…"}` (`legacy/remote_ui.mjs:253-254`).
  The secret is generated once per process and kept in memory only
  (`ENROLL_SECRET`, `legacy/remote_ui.mjs:78,253`).

### 3.9 `POST /<route>` — paired session, Origin + Content-Type checks

Route must be in `POST_ROUTES = {tap, type, key, scroll, goto, back, done, login, lock}`
(proxied) or `OWN_POST = {unlock, enroll, passkey-add, passkey-unlock, passkey-remove}`
(handled locally) (`legacy/remote_ui.mjs:43-44,593`); anything else → 404
(`legacy/remote_ui.mjs:608`). Checks in order:

- `Origin` must equal `"https://" + Host` — or `"http://" + Host` only when
  `TS_SERVE_PORT` is unset (local test hook `LOCAL_HTTP_ORIGIN`, `legacy/remote_ui.mjs:40,594`) —
  else 403;
- `Content-Type` must match `/^application\/json\b/i` else 415 (`legacy/remote_ui.mjs:595`);
- body > 4096 chars → 413 (`legacy/remote_ui.mjs:597`).

#### 3.9.1 Proxied routes — `POST_ROUTES`

The body is forwarded verbatim to `POST /<PHONE_TOKEN>/<route>` on the gate
(`legacy/remote_ui.mjs:605`); the gate's response status/headers/body are relayed.
Special case: `done` with upstream 200 sets `pairingClosed = true`
(`legacy/remote_ui.mjs:605`).

#### 3.9.2 `POST /unlock` — handled locally (vault gate), NOT proxied

Request `{"code": "<6 digits>", "passphrase": "<12..256 chars>", "sites"?: string[]}`
(`legacy/remote_ui.mjs:137-138`). Steps (`legacy/remote_ui.mjs:130-150`):

1. `gateBusy` serialises attempts (parallel requests cannot race past the lockout)
   (`legacy/remote_ui.mjs:78,132-133`);
2. persistent lockout check (`isLockedOut`, `legacy/remote_ui.mjs:135`);
3. shape checks → refusal (`legacy/remote_ui.mjs:138`);
4. open `totp.enc` **with the passphrase** (scrypt key of its own salt) — a wrong
   passphrase is the same refusal + failure count as a wrong code
   (`openTotp`, `legacy/remote_ui.mjs:81-87,140`);
5. `verifyTotp(secret, code, now, lastCounter)` — RFC 6238, ±1 step window,
   `counter <= lastCounter` is rejected as a replay, all candidates compared
   constant-time (`legacy/remote_vault.mjs:264-274`; called at `legacy/remote_ui.mjs:143`);
6. the new `lastCounter` is persisted (same key+salt, fresh IV, atomic write) **before**
   anything else (`persistCounter`, `legacy/remote_ui.mjs:89-91,144`); if persisting fails the
   code is refused;
7. only then `{passphrase, sites}` is forwarded over loopback to the gate's
   `POST /<PHONE>/unlock` (`forwardUnlock`, `legacy/remote_ui.mjs:111-119,147`); non-200 counts
   as a failure;
8. success → `clearFailures` + `pairingClosed = true`, 200 `{"ok":1}`
   (`legacy/remote_ui.mjs:148-150`).

Every failure: padded to a fixed 2500 ms (`GATE_DELAY_MS`, `legacy/remote_ui.mjs:75-76`) so
the failing step is not timing-visible, then 403 `{"error":"no"}`
(`refuse`, `legacy/remote_ui.mjs:103-109`); the failure is recorded in `lockout.json`
(`recordFailure`: 3 consecutive failures → lockout `15 min × 2^k` (k = previous
lockouts), cap 24 h — `legacy/remote_vault.mjs:296-314`); on the failure that triggers the
lockout, `burn()` nulls the session, sets `pairingClosed` and exits the process after
300 ms (`legacy/remote_ui.mjs:99-101,105-109`) — the supervisor then tears the whole stack
down (`legacy/remote_supervisor.mjs:80-81`). The code, the passphrase and which step failed
are never logged (comment + code, `legacy/remote_ui.mjs:73,107-108`).

#### 3.9.3 `POST /enroll` — handled locally

Request `{"code": "<6 digits>", "passphrase": string, "passphrase2": string}`
(`legacy/remote_ui.mjs:263`). Requires enrollment open and `ENROLL_SECRET` present
(`legacy/remote_ui.mjs:258`); lockout check (`legacy/remote_ui.mjs:261`);
`passphrase === passphrase2` and `strongPass` (≥20 chars, ≤256, no whitespace, ≥3 of
lowercase/uppercase/digit/symbol — `legacy/remote_ui.mjs:152-153`) else
**400 `{"error":"weak"}` which is NOT counted as a failure** (`legacy/remote_ui.mjs:264`);
`verifyTotp(ENROLL_SECRET, code, now, -1)` (`legacy/remote_ui.mjs:265`); then writes
`totp.enc` (secret + verified counter, encrypted under the passphrase) and an **empty**
`profile.vault` under the same passphrase (`legacy/remote_ui.mjs:267-270`) — if the second
write fails the first is rolled back (`legacy/remote_ui.mjs:271`); write error →
500 `{"error":"store"}`. Success → 200 `{"ok":1}`, `clearFailures` (`legacy/remote_ui.mjs:274-276`).

#### 3.9.4 `POST /passkey-add` — handled locally

Request `{"code", "passphrase", "credentialId": /^[A-Za-z0-9_-]{16,300}$/,
"prfOutput": base64 ≥32 bytes, "prfSalt": base64 ≥16 bytes, "rpId": /^[a-z0-9.-]{1,253}$/,
"counter"?}` (`legacy/remote_ui.mjs:166-170`). Requires `profile.vault` to exist
(`legacy/remote_ui.mjs:172`), opens `totp.enc` with the passphrase, verifies the TOTP
(replay-protected, counter persisted) — **both factors once** (`legacy/remote_ui.mjs:174-178`),
then derives the vault key from `profile.vault` itself (its own salt — different from
`totp.enc`'s salt, which is why the key that opens `totp.enc` does NOT open the vault)
(`legacy/remote_ui.mjs:182`), computes `kek = HKDF-SHA256(prfOutput, prfSalt, <fixed app label>, 32)`
(`prfWrappingKey`, `legacy/remote_vault.mjs:121-124`), wraps the 32-byte vault key under it
with AES-256-GCM (AAD = fixed 4-byte label; layout `iv(12)|tag(16)|ct(32)`)
(`wrapVaultKey`, `legacy/remote_vault.mjs:126-132`), and writes `passkey.enc` as **plain JSON**
`{"v":1,"credentialId","rpId","prfSalt","wrap","counter","createdAt"}` atomically
(`legacy/remote_ui.mjs:185-188`). All key material is zeroed afterwards (`legacy/remote_ui.mjs:190-198`).
Success → 200 `{"ok":1}` + `clearFailures` (`legacy/remote_ui.mjs:198-199`).

#### 3.9.5 `POST /passkey-unlock` — handled locally

Request `{"prfOutput": base64 ≥32 bytes, "sites"?, "counter"?}` (`legacy/remote_ui.mjs:209-211`).
Reads `passkey.enc`, derives `kek` from the PRF output + stored salt, unwraps the vault
key (`unwrapVaultKey`, `legacy/remote_vault.mjs:134-143`; called at `legacy/remote_ui.mjs:214`) —
a different passkey / tampered file is the same generic refusal as a wrong code —
then forwards **only the unwrapped 32-byte key** to the gate's
`POST /<PHONE>/unlock-vaultkey` (`forwardVaultKey`, `legacy/remote_ui.mjs:121-129,216`).
The assertion counter is recorded but never relied on (no public key is held)
(`legacy/remote_ui.mjs:218`). Success → 200 `{"ok":1}`, `clearFailures`, `pairingClosed=true`
(`legacy/remote_ui.mjs:225-227`).

#### 3.9.6 `POST /passkey-remove` — handled locally

Request `{"code", "passphrase"}`; verifies TOTP + passphrase (counter persisted),
then deletes `passkey.enc` and its `.bak` (`legacy/remote_ui.mjs:230-248,97`).
200 `{"ok":1}`.

### 3.10 UI route × state matrix

States: **N** = no valid session cookie; **S** = valid session; **C** = pairing closed
(after `done` or after a successful `unlock`/`passkey-unlock` — `legacy/remote_ui.mjs:148,225`).

| route               | method | N                                                                     | S                        | C               |
| ------------------- | ------ | --------------------------------------------------------------------- | ------------------------ | --------------- |
| `/?k=…`             | GET    | 302 + cookie if key valid, in window, uses left; else 403             | 302 `/`                  | 403             |
| `/`                 | GET    | 403 `pair link required`                                              | 200 page                 | 200 page        |
| `/open`             | GET    | 200 `{open,until}` (Host check still applies)                         | 200                      | 200             |
| `/finish`           | GET    | 403                                                                   | 302 app scheme           | 302             |
| `/frame`, `/status` | GET    | 403                                                                   | proxied                  | proxied         |
| `/mode`             | GET    | 403                                                                   | 200                      | 200             |
| `/enroll`           | GET    | 403                                                                   | 200 / 404 / 403 per §3.8 | same            |
| `POST /tap          | type   | key                                                                   | scroll                   | goto            | back | done | login                                                                                                       | lock`                                             | POST | 403 | proxied (Origin+JSON checks first: 403/415/413) | proxied; `done`→200 closes pairing |
| `POST /unlock       | enroll | passkey-add                                                           | passkey-unlock           | passkey-remove` | POST | 403  | local vault gate (2.5 s pad; 403 `{"error":"no"}` / 400 `{"error":"weak"}` / 500 `{"error":"store"}` / 200) | same, but `unlock` success impossible once closed |
| anything else       | any    | 404 (after Host check; 421 wrong Host, 403 cross-site Sec-Fetch-Site) | 404                      | 404             |

## 4. Notes and contradictions with the author notes

- The supervisor header comment says the pairing link "works at most twice"
  (`legacy/remote_supervisor.mjs:11`), but the code default is `MAX_PAIRINGS = 1`
  (`legacy/remote_ui.mjs:48`) and the supervisor never sets `MAX_PAIRINGS`. **The code wins:
  one use by default.**
- `remote_login.mjs`'s own usage comment says `TTL_MIN=120` (`legacy/remote_login.mjs:5`) but
  the standalone default is 240 min (`legacy/remote_login.mjs:38`); the supervisor passes
  `TTL_MIN || 120` (`legacy/remote_supervisor.mjs:84`). Effective default under the
  supervisor: 120 min.
- `DEV_MODE` is **on by default** in the legacy gate (`DEV_MODE !== "0"`,
  `legacy/remote_login.mjs:282`); PLAN §5.4 splits this into `agent.input` (default true) and
  `agent.unsafeCredentialAccess` (default false) — a deliberate behaviour change, not
  a doc error.
- The legacy `GET /<token>/` page and `remote_ui`'s page are served from inline
  template literals; the known hazard (backslashes eaten by the template literal,
  invisible to `node --check`) is documented in PLAN §I10 and guarded by
  `legacy/page_load_check.mjs`.
