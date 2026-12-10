# Legacy threat model — ground truth from `legacy/`

Method: every mitigation below is backed by a `legacy/<file>:<line>` citation to the
code that implements it. Claims that appear only in the original author's notes
(`/home/orh/tapin-work/ref/*.md`, not in this repo) and could **not** be found in the
code are explicitly labelled `claimed in author notes, NOT found in code`. Where the
notes contradict the code, §6 says so. Hard-coded personal values (site hosts, app
schemes) are referenced by citation only, never copied (PLAN §2.8).

## 1. Assets

1. The owner's credentials **while being typed** into a site — must never reach the
   agent, disk or logs.
2. The logged-in session (cookies/localStorage of the allowed sites) inside the
   browser, and at rest inside the encrypted vault (`profile.vault`).
3. The browser itself as an oracle: screen (`frame`/`snap`), page text (`text`),
   storage (`auth`) — readable by the agent only after the owner pressed Done.
4. The machine behind the loopback APIs: anything that can call
   `127.0.0.1:9340`/`9341` drives or reads the browser.
5. The pairing link / pairing key: a bearer credential for the phone UI.
6. The TOTP secret (`totp.enc`) and the vault passphrase: the two factors gating
   every unlock.
7. The persistent browser identity (fingerprint) stored in the vault.
8. The phone page as a phishing surface (full-screen page without URL bar) —
   mitigated by Host allow-listing (§3.3).

## 2. Actors and trust boundaries

| actor                               | knows / holds                                                                                                           | boundary                                                                                                                                                                                                        |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Owner (phone)                       | pairing link, TOTP (in a personal password manager), passphrase, passkey                                                | pairs via `?k=`, gets cookie `s`; can see screen, type, unlock, done, lock                                                                                                                                      |
| Agent (AI)                          | `REMOTE_LOGIN_TOKEN` only; relays the pairing link to the owner                                                         | gate routes `snap text probe auth headers reqkeys captures nav apiget close` (+ `[DEV]` routes), 403 until Done                                                                                                 |
| Same-machine / same-OS-user process | everything on disk, env of the children, the loopback ports, process memory                                             | explicitly **out of scope** (comment: "Same-OS-user processes are out of scope: they can drive the loopback ports directly", `legacy/remote_ui.mjs:46-47`; vault header comment `legacy/remote_vault.mjs:1-13`) |
| Tailnet peer                        | can reach the UI server through `tailscale serve` (`legacy/remote_supervisor.mjs:96`); without the pairing key: nothing | Host allow-list + pairing key + session cookie + POST Origin checks                                                                                                                                             |
| Hostile web page on an allowed host | whatever that site's JS can do in the browser                                                                           | navigation/host guard (§4); `claimed in author notes, NOT found in code`: the page "can still do what that site allows" (no code — inherent)                                                                    |

Trust boundaries in the code:

- **Loopback only**: gate binds `127.0.0.1` (`legacy/remote_login.mjs:625`), UI binds
  `127.0.0.1` (`legacy/remote_ui.mjs:609`); the only publication is the supervisor's
  foreground `tailscale serve --https=<port> http://127.0.0.1:<uiPort>` child
  (`legacy/remote_supervisor.mjs:96`). No other bind exists.
- **Two roles, two tokens**: `PHONE_TOKEN` (screen + input) vs `REMOTE_LOGIN_TOKEN`
  (agent routes) (`legacy/remote_login.mjs:43-47`); compared constant-time with a
  length check (`tokEq`, `legacy/remote_login.mjs:276`; UI `eq`,
  `legacy/remote_ui.mjs:51`). A malformed `PHONE_TOKEN` exits the process instead of
  merging the roles (`legacy/remote_login.mjs:46`); vault mode requires the tokens to
  differ (`legacy/remote_login.mjs:61`). The supervisor mints both and knows both
  (`legacy/remote_supervisor.mjs:36-37`); the agent gets only `REMOTE_LOGIN_TOKEN`.
- **The agent cannot press Done / pair / unlock**: those routes are not in
  `AGENT_ROUTES` (`legacy/remote_login.mjs:277,283,416`).
- **UI ↔ gate**: the UI server proxies only `GET frame status` and
  `POST tap type key scroll goto back done login lock` with the phone token
  (`legacy/remote_ui.mjs:42-44,587,605`); it never proxies `unlock` (handled locally
  after the TOTP gate, `legacy/remote_ui.mjs:600`), and the gate refuses
  `unlock` from the agent token by construction (route sets + distinct tokens).

## 3. Mitigations

### 3.1 Pairing link

- One-use by default, first pairing wins: `MAX_PAIRINGS = +env || 1`, counted before
  the async upstream call; window `PAIR_WINDOW_MIN` default 15 min from process start;
  wrong keys never consume a pairing (`legacy/remote_ui.mjs:48-49,549-550,564-565`).
- Every pairing first re-locks the agent routes upstream (`POST /pair`,
  `legacy/remote_ui.mjs:552` → `legacy/remote_login.mjs:553-556`); if that fails no
  session is issued (`legacy/remote_ui.mjs:554`).
- `done` closes pairing permanently (`pairingClosed`, `legacy/remote_ui.mjs:605`;
  gate-side `doneOnce`, `legacy/remote_login.mjs:554,614`); a successful `unlock` also
  sets `doneOnce`, so in vault mode pairing is closed after unlock
  (`legacy/remote_login.mjs:600`).
- The link file lives outside the agent-readable OUT dir, mode 0600, with a random
  name in the OS temp dir; only its **path** is printed on the `READY` line
  (`legacy/remote_supervisor.mjs:40-42,92`); deleted at startup and shutdown
  (`legacy/remote_supervisor.mjs:56,70`; `legacy/remote_ui.mjs:615`).
- Pairing key format enforced (24–64 hex) at startup (`legacy/remote_ui.mjs:29`).

### 3.2 Session cookie

- `s=<48 hex>`; `HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=14400`
  (`legacy/remote_ui.mjs:557`); server-side single `SESS`, replaced by each new
  pairing, compared constant-time (`legacy/remote_ui.mjs:51-53,555`).
- Every non-root route requires the session (`legacy/remote_ui.mjs:584`), except the
  deliberate presence probe `/open` which returns only `{open, until}`
  (`legacy/remote_ui.mjs:575-583`).
- Page response headers: `cache-control: no-store`, `x-content-type-options: nosniff`,
  `referrer-policy: no-referrer`, CSP
  `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`
  (`legacy/remote_ui.mjs:54,568-570`). Proxied responses also get `no-store` +
  `nosniff` (`legacy/remote_ui.mjs:61`).

### 3.3 Host / Origin / Sec-Fetch checks on the UI server

- `Host` (with port) must be in `UI_HOSTS` else 421 — DNS-rebinding guard
  (`legacy/remote_ui.mjs:537-538`; `UI_HOSTS` = the machine's own tailscale DNS name +
  serve port, or loopback names when tailscale is off, `legacy/remote_supervisor.mjs:50`).
- `Sec-Fetch-Site` present and not `same-origin`/`none` → 403
  (`legacy/remote_ui.mjs:539-540`).
- POSTs require `Origin === "https://<Host>"` (or `http://<Host>` only when
  `TS_SERVE_PORT` is unset, i.e. local loopback tests — `LOCAL_HTTP_ORIGIN`,
  `legacy/remote_ui.mjs:40,594`) **and** `Content-Type: application/json` else 415
  (`legacy/remote_ui.mjs:595`); body ≤ 4096 else 413 (`legacy/remote_ui.mjs:597`).
  CSRF-resistant combination: SameSite=Strict cookie + Origin + JSON content type.

### 3.4 Two-role tokens and the route gates on the gate server

- Route-set gate, agent locked gate, phone locked gate, pre-unlock no-browser gate:
  `legacy/remote_login.mjs:416,418,419,421` (see `docs/api.md` §1.1). Until Done (or a
  restored session), every agent route except `status`/`close` is 403
  (`legacy/remote_login.mjs:418`); in vault mode the phone role is also restricted
  while locked to `"", pair, unlock, unlock-vaultkey, lock` (`legacy/remote_login.mjs:279,419`).
- `agentOpen()` = `unlocked && agentGate`; unlock sets `agentGate` only when cookies
  were actually restored, otherwise Done is required; `login` re-locks
  (`legacy/remote_login.mjs:295,600,612-620`).

### 3.5 Navigation guard (browser confinement)

- URL rule `urlBlocked` (`legacy/remote_login.mjs:125-133`): only `https:`
  navigations; `data:`/`blob:`/`about:` blocked (except `about:blank`); no
  userinfo; top-level navigations additionally restricted to `navAllowed` = site
  hosts (`okHost`, `legacy/remote_login.mjs:66`) or `SSO_HOSTS` (env + per-site
  defaults, exact or parent-domain match, `legacy/remote_login.mjs:114-115,124`);
  every request (incl. subresources) must pass `hostBlocked`.
- `hostBlocked` (`legacy/remote_login.mjs:105-112`): rejects empty, trailing-dot,
  single-label, colon-containing and IPv4-literal names; rejects
  `localhost|local|internal|lan|home.arpa|ts.net|nip.io|sslip.io|xip.io|localtest.me|lvh.me`
  suffixes; otherwise resolves DNS and rejects if **any** answer is private
  (`privateIp`: loopback, RFC1918, CGNAT 100.64/10, link-local, 0/8, 198.18/15,
  multicast ≥224, `::`, `::1`, ULA fc/fd, fe80::/10, `::ffff:` —
  `legacy/remote_login.mjs:91-93`). Unresolvable = blocked (fail closed), 3 s DNS
  timeout, 5 min memo cache ≤500 entries (`legacy/remote_login.mjs:97-103`).
- Guard 1, Playwright route on `**/*`: first request of every frame + all
  subresources; top-level = `isNavigationRequest() && parentFrame() === null`;
  blocked → `abort("blockedbyclient")` and a log line with the URL **query stripped**
  (`legacy/remote_login.mjs:175-180,178`).
- Guard 2a, Chromium only: CDP `Fetch.enable` on all requests at Request stage;
  `Fetch.requestPaused` handler applies `urlBlocked` (main frame held to the
  navigation rule via `MAIN_FRAME`, read **once** at startup because asking inside the
  paused handler deadlocks; **never awaits another CDP command inside the handler**)
  and fails/continues the request (`legacy/remote_login.mjs:183-197`). Covers redirect
  hops that Playwright's route does not see (comment, `legacy/remote_login.mjs:184`).
- Guard 2b, Firefox/Camoufox (no CDP): a PAC file served as a
  `data:application/x-ns-proxy-autoconfig` URL, `network.proxy.type: 2`, evaluated by
  Firefox for **every** request incl. redirect hops; private/loopback/IP-literal/
  tailnet names go to a dead proxy `127.0.0.1:9`; IPv6 answers checked by hand because
  `isInNet` is IPv4-only (`legacy/remote_login.mjs:142-156,167-169`).
- Guard 3: if any hop of a redirect chain is blocked, log it and park the main frame on
  `about:blank` (`legacy/remote_login.mjs:199-204`).
- Popups/`target=_blank` closed (`legacy/remote_login.mjs:206`); service workers
  blocked in both engines (`serviceWorkers: "block"`, `legacy/remote_login.mjs:164,171`);
  Chromium launched with `chromiumSandbox: true` and no `--no-sandbox`
  (`legacy/remote_login.mjs:163`).
- Vault mode additionally restricts everything to the **selected** sites for the
  unlock window: `setSelection` sets `ACTIVE_HOSTS`/`SSO_HOSTS`; `goto` only to selected
  sites; cookie/origin filters use the selected families
  (`legacy/remote_login.mjs:64-66,76-77,119-123,521-525`).

### 3.6 Vault crypto (`legacy/remote_vault.mjs`)

- Key derivation: `scryptSync(passphrase, salt, 32, {N: 2^17, r: 8, p: 1, maxmem: 256 MiB})`
  (`legacy/remote_vault.mjs:22-25`).
- `profile.vault` layout `RVLT1 | salt(16) | iv(12) | tag(16) | ciphertext`,
  AES-256-GCM, **AAD = magic + salt + siteTag** (siteTag `"profile"`,
  `legacy/remote_login.mjs:58`; AAD at `legacy/remote_vault.mjs:18,28,31-37`); fresh
  random IV per write (`legacy/remote_vault.mjs:33`); one generic error for wrong
  passphrase / tamper / truncation / wrong magic ("no oracle",
  `legacy/remote_vault.mjs:20,47-60`).
- `totp.enc` layout `RTOT1 | salt(16) | iv(12) | tag(16) | ct`, its **own salt** (so
  the two files use different scrypt salts and the TOTP key never opens the vault),
  AES-256-GCM, AAD = magic+salt (`legacy/remote_vault.mjs:70-80,82-103`). Counter
  rewrites keep the same key+salt with a fresh IV (`legacy/remote_vault.mjs:74-80`;
  `legacy/remote_ui.mjs:89-91`).
- Atomic writes: temp file mode 0600 → previous file copied to `<file>.bak` → rename
  (`legacy/remote_vault.mjs:105-110`; lockout file likewise `legacy/remote_vault.mjs:305`).
- In-memory key hygiene: the passphrase is never kept past the unlock handler
  (`b.passphrase = null`, `legacy/remote_login.mjs:585`); only the derived key + salt
  stay in memory, zeroed at shutdown and on failed unlock
  (`legacy/remote_login.mjs:354,597,608`; `legacy/remote_vault.mjs:43-45,60`).
- Unlock refuses when `profile.vault` is missing — no silent re-keying
  (`legacy/remote_login.mjs:566`); enrollment always creates an empty vault
  (`legacy/remote_ui.mjs:270`).
- Save = **merge**: `mergeProfileState` keeps unselected sites' cookies/origins exactly
  as decrypted, replaces selected ones, keeps a selected-but-never-visited origin's
  localStorage (Playwright `storageState` only lists visited origins), drops unknown
  origins, preserves the fingerprint (`legacy/remote_vault.mjs:210-227`). Saves happen
  on `done`, every 5 min, and in `shutdown` before `browser.close()`
  (`legacy/remote_login.mjs:320-336,361,353,613`).
- No third-party/IdP cookies are ever saved or loaded: `SITE_FAMILY` covers only the
  configured site families (`legacy/remote_vault.mjs:185-199`); `loadState` filters
  cookies/origins through it (`legacy/remote_login.mjs:338-349`).
- Fingerprint: shape-checked (`validFingerprint`), exposed only as an 8-hex SHA-256
  hash (`fpHash`) (`legacy/remote_vault.mjs:170-181`); restored from the vault at
  unlock (`legacy/remote_login.mjs:589-590,300-309`).
- DPAPI helpers exist but are **not used for the TOTP secret** (comment:
  "NOT used … any same-user process can unprotect it") — `legacy/remote_vault.mjs:280-293`;
  `dpapiProtect`/`dpapiUnprotect` have no callers outside the module and its test.
- Vault dir ACL-restricted to the current user, best effort (`icacls`,
  `legacy/remote_vault.mjs:322-329`; called by the supervisor `legacy/remote_supervisor.mjs:35`).

### 3.7 TOTP + replay guard + lockout

- RFC 6238 (SHA-1, 30 s step, 6 digits): `totp`/`hotp`/`verifyTotp`
  (`legacy/remote_vault.mjs:253-274`); `verifyTotp` accepts current step ±1 and
  rejects any `counter <= lastCounter` (replay), comparing every candidate with
  `timingSafeEqual` (`legacy/remote_vault.mjs:264-274`).
- The verified counter is persisted **before** the unlock proceeds
  (`legacy/remote_ui.mjs:144,89-91`).
- Persistent lockout: `lockout.json` `{fails, until, lockouts}`; 3 consecutive
  failures → `until = now + min(15 min × 2^lockouts, 24 h)`, `lockouts++`
  (`legacy/remote_vault.mjs:296-314`); a corrupt/unreadable lockout file fails closed
  (`MAX_SAFE_INTEGER`, `legacy/remote_vault.mjs:303`); success resets `fails` but
  **keeps the lockout level** (`clearFailures`, `legacy/remote_vault.mjs:316-317`);
  `isLockedOut` checked before every gate attempt (`legacy/remote_ui.mjs:135,164,206,232,261`).
- All unlock/enroll answers padded to a constant 2500 ms (`legacy/remote_ui.mjs:75-76,103-109`);
  `gateBusy` serialises attempts (`legacy/remote_ui.mjs:78`); the 3rd consecutive
  failure burns the pairing and exits the process (→ supervisor stops everything)
  (`legacy/remote_ui.mjs:99-109`).
- Wrong passphrase = same generic 403 + failure count as a wrong code
  (`legacy/remote_ui.mjs:140, remote_vault.mjs:71`).

### 3.8 Passkey wrap (WebAuthn PRF / HKDF)

- `passkey.enc` is plain JSON **by design**: `{v, credentialId, rpId, prfSalt, wrap, counter, createdAt}` —
  readable by anyone, useful to no one (`legacy/remote_vault.mjs:113-118`);
  shape-validated by `parsePasskeyState` (`legacy/remote_vault.mjs:145-153`).
- Wrapping key = `HKDF-SHA256(prfOutput, prfSalt, <fixed app-specific label>, 32)`
  (`prfWrappingKey`, `legacy/remote_vault.mjs:121-124`); `wrap` = the 32-byte vault
  key under AES-256-GCM with AAD `RPK1`, layout `iv|tag|ct(32)`
  (`legacy/remote_vault.mjs:126-143`). The PRF output never leaves the authenticator
  and is never stored/logged/forwarded; only the unwrapped vault key is forwarded to
  the gate (`legacy/remote_ui.mjs:121-129,214-216`; gate side `unlock-vaultkey`,
  `legacy/remote_login.mjs:560-609`).
- Enrollment requires both factors once (fresh TOTP code + passphrase) and proves the
  passphrase opens the vault before writing (`legacy/remote_ui.mjs:159-199`, esp.
  `182-188`); removal requires code + passphrase (`legacy/remote_ui.mjs:230-248`).
- Wrong PRF / wrong authenticator / tampered file → same generic refusal + failure
  count (`legacy/remote_ui.mjs:214-215,103-109`); assertion counter advisory only
  (`legacy/remote_ui.mjs:218`).

### 3.9 Capture hygiene

- Nothing is captured before Done: the capture listener returns while `!loggedIn`
  (`legacy/remote_login.mjs:249`).
- URL filter `SKIP_URL` (login/auth/token/otp/session/telemetry/… —
  `legacy/remote_login.mjs:79`); only JSON content-type; bodies < 150 bytes dropped;
  request bodies matching `SENSITIVE_BODY` dropped (`legacy/remote_login.mjs:80,251-254`);
  response bodies that look token-ish (`TOKENISH`: JWTs, `"…token…":` keys) or contain
  PII (9-digit ID, phone pattern, Luhn-valid 13–19 digit numbers) are dropped
  (`legacy/remote_login.mjs:82-88,255`).
- The capture index keeps only URL path (query stripped), query-param **names**, body
  **keys**, method, status, length (`legacy/remote_login.mjs:257-261`).
- `apiget` validates the parsed URL: single hard-coded origin, fixed read-only path
  whitelist (URL-normalised, so `/../`, `%2e%2e`, encoded slashes fail), no userinfo;
  the response body is never echoed — only `{status, len, saved}`; saved only when
  200, > 400 bytes, not unsafe (`legacy/remote_login.mjs:530-551`).
- Captured per-API request headers strip `cookie`/`set-cookie`/`content-length`/`host`
  and pseudo-headers (`legacy/remote_login.mjs:243-244`); `auth`/`headers` expose names
  and lengths only (`legacy/remote_login.mjs:451-476`).
- Typed text is never echoed, logged or written (`legacy/remote_login.mjs:482-486,498-509`);
  screenshots stay in memory (one 300 ms buffer, one in flight)
  (`legacy/remote_login.mjs:286-293,428-430`).
- The `[DEV]` full request log (`dev_log.jsonl`, headers incl. Authorization, bodies) is
  written only for the one dev-scope site and is **deleted at shutdown**
  (`legacy/remote_login.mjs:224-235,356`).
- Logs: gate logs go to stderr with a `[remote_login]` prefix; blocked URLs are logged
  with the query string stripped and truncated to 80 chars (`legacy/remote_login.mjs:137,178,194,202`);
  a caller-chosen token is never re-printed (`legacy/remote_login.mjs:627`); vault save
  failures log no detail (`legacy/remote_login.mjs:332`); the supervisor prints only the
  pair-link **path** (`legacy/remote_supervisor.mjs:92`).

### 3.10 Supervisor lifecycle

- One command starts gate, UI and the tailscale mapping; **any child exit or signal
  stops everything**, nothing is restarted (`legacy/remote_supervisor.mjs:80-81,103`);
  `stopAll` first POSTs `/close` to the gate (2.5 s timeout) and waits up to 10 s so
  the vault is saved before the browser closes, then kills the children, runs
  `tailscale serve --https=<port> off`, deletes the pair-link file, exits
  (`legacy/remote_supervisor.mjs:60-71`).
- Children are spawned with `EXIT_WITH_PARENT=1` on a stdin pipe that is never written;
  if the supervisor dies, the pipe closes and each child exits itself — the UI child
  also undoes the tailscale mapping and deletes the link file
  (`legacy/remote_supervisor.mjs:77`, `legacy/remote_login.mjs:634`,
  `legacy/remote_ui.mjs:610-617`).
- `tailscale serve` runs as a **foreground child** (not `--bg`), so the mapping lives
  exactly as long as the process; stale mapping removed at startup and shutdown
  (`legacy/remote_supervisor.mjs:54,69,96`).
- TTL (`shutdown("ttl")`, `legacy/remote_login.mjs:360`), idle expiry counting only
  real actions — `frame`/`status` polling excluded (`legacy/remote_login.mjs:422,364-366`),
  and the hard unlock window `UNLOCK_MIN` (`legacy/remote_login.mjs:601-602`).
- `claimed in author notes, NOT found in legacy code`: "a stack nobody paired with
  stops itself after the pair window" (PLAN §I7) — no such timer exists in
  `legacy/`; the pair window only stops _new_ pairings (`legacy/remote_ui.mjs:549`).

## 4. Residual risks — what an attacker can still do

**Attacker on the same machine / same OS user** (explicitly out of scope per the code
comments `legacy/remote_ui.mjs:46-47`, `legacy/remote_vault.mjs:1-13`):

- read both tokens from the children's environment and call the loopback ports
  directly, bypassing the UI server entirely;
- read, delete or replace every file in the vault dir, including `lockout.json`
  (DoS / lockout reset) and roll `totp.enc`/`profile.vault` back to an older `.bak`
  (accepted rollback; a rolled-back `lastCounter` would need a code already seen) —
  stated in the code header `legacy/remote_vault.mjs:10-13`;
- read process memory / the browser temp profile during an unlock window;
- edit the scripts or launch them with its own `NODE_OPTIONS`
  (`claimed in author notes, NOT found in code` — the notes state it, no code can
  prevent it).
- Cannot: derive the passphrase, compute a TOTP code without opening `totp.enc` with
  the passphrase, or open `profile.vault` without the key — both blobs are
  AES-256-GCM under a scrypt key (`legacy/remote_vault.mjs:22-103`).

**Attacker on the tailnet** (can reach only the UI server, `legacy/remote_supervisor.mjs:96`):

- without the pairing key: 403 everywhere except `GET /open` (`{open, until}` only)
  and the Host-gated 421/403s (`legacy/remote_ui.mjs:538-540,565,575-584`);
- with a relayed link (the agent has to forward it): can win the single pairing if it
  is first — mitigations: one-use default, every pairing re-locks the agent routes,
  Done/unlock close pairing for good (`legacy/remote_ui.mjs:48-49,549-565,605`);
  then it holds the session cookie and can see the screen and type until the stack
  stops — by design, that is the owner's role;
- can brute-force the unlock gate: mitigated by the persistent exponential lockout
  (3 fails → 15 min × 2^k, cap 24 h, survives restarts and successes),
  constant 2.5 s answer padding, serialised attempts, and pairing burn + process exit
  on the locking failure (`legacy/remote_ui.mjs:75-76,78,99-109`,
  `legacy/remote_vault.mjs:296-319`); cannot mint codes without the passphrase;
- DNS rebinding against the UI server: blocked by the exact Host allow-list incl.
  port (`legacy/remote_ui.mjs:537-538`); CSRF: Origin + JSON content-type +
  SameSite=Strict (`legacy/remote_ui.mjs:557,594-595`).

**Browser-level residuals stated in the code comments**: redirect hops inside
cross-process iframes and WebSockets are not covered by the CDP guard
(`legacy/remote_login.mjs:184`); the PAC/CDP experiments (302→loopback refused etc.)
are author claims in comments (`legacy/remote_login.mjs:139-141`) — the guard code
itself is cited above.

**App-side claims — `claimed in author notes, NOT found in code`** (they live in the
companion mobile app, not in `legacy/`): camera/mic/motion denial in the app WebView;
the app opening the link only for its saved host on the serve port with the marker
fragment and refusing other links; `Funnel` staying off (no funnel invocation exists
in the code at all — only `serve` is used, `legacy/remote_supervisor.mjs:54,69,96`).

## 5. Author-notes claims contradicted by the code

- "One vault per site, the site tag bound into the GCM AAD" (author notes): the code
  uses **one** profile (`profile.vault`, tag `"profile"`, `legacy/remote_login.mjs:57-58`)
  and limits the window per unlock via `setSelection` (`legacy/remote_login.mjs:119-123`).
  The AAD siteTag mechanism exists (`legacy/remote_vault.mjs:28`) but only `"profile"`
  is used in vault mode.
- "The TOTP secret (stored DPAPI-protected …)" (author notes, older section): the code
  explicitly says DPAPI is **not** used for the TOTP secret any more
  (`legacy/remote_vault.mjs:280-281`); the DPAPI helpers are dead code.
- "The pairing link works at most twice" (`legacy/remote_supervisor.mjs:11` header
  comment): code default is `MAX_PAIRINGS = 1` (`legacy/remote_ui.mjs:48`).

## 6. Test evidence in `legacy/`

`legacy/remote_vault.test.mjs` (unit: scrypt/AES-GCM round-trips, AAD siteTag
separation, fresh IV per write, `.bak` retention, lockout progression incl. corrupt-file
fail-closed, TOTP RFC 6238 vectors + replay, merge semantics),
`legacy/passkey.test.mjs` (PRF/HKDF wrap/unwrap, salt binding, raw-key open),
`legacy/remote_vault_integ.mjs` (live stack: pairing 302 + second use 403, agent 403
while locked, enroll, wrong passphrase, replayed code refused, unlock, done, save,
restore after restart with identical fingerprint hash, 3-failure lockout persists,
no passphrase in any log/out/vault file),
`legacy/devscope_check.mjs`, `legacy/passkey_gate_check.mjs`, `legacy/passkey_smoke.mjs`,
`legacy/page_load_check.mjs` (served page script parses via `vm.Script`).
These were written by the original author and are **not re-run here**; this task is
documentation only (see report).
