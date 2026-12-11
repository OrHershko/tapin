# UI server (phone page host)

The UI server is the only tapin process meant to be reachable from a phone. It binds
`127.0.0.1` and is published exclusively by the supervisor's optional `tailscale serve`
mapping. It serves the phone page (owned by `src/ui/page/`), mints the phone session, runs the
vault gate (TOTP/passphrase/passkey) and proxies a small, fixed phone allow-list to the gate.

Code: `src/ui/{main,index,boot,server,router,pairing,session,proxy,security-headers,vault-gate,enroll,passkey-routes,vault-input}.mjs`.

## Boot protocol

The supervisor spawns `src/ui/main.mjs` and writes one JSON line to stdin (PLAN §5.7):

```json
{
  "role": "ui",
  "config": { "...": "the frozen Config object" },
  "secrets": { "phoneToken": "<24-64 hex>", "pairKey": "<24-64 hex>" },
  "gatePort": 9340,
  "vaultDir": "/absolute/path",
  "uiHosts": ["host[:port]", "..."],
  "siteLabels": { "<siteId>": "<label>" }
}
```

`boot.mjs` rejects unknown keys, malformed tokens, relative vault paths and invalid host
specs. stdout carries JSON events only: `{"event":"ready","port":n}` once listening,
`{"event":"paired","count":n}` after every successful pairing (the supervisor's pair-window
watch) and `{"event":"stopped","reason":"..."}` before exit. stdin EOF means the supervisor died
and closes the server. Exit codes: `0` clean, `2` invalid boot message, `1` runtime failure or a
lockout burn (so the supervisor tears the whole stack down).

`startUi(boot, deps)` is the library entry point. `deps` accepts `logger`, `now`, `rng`,
`sleep`, `fetch`, `page` (tests inject a fake page module), `port` (`0` = ephemeral, tests),
`onClose` and `onPaired(count)` (the entry point turns it into the stdout event; the library
never prints). It returns `{port, close(reason), getState()}`. `getState()` includes
`pairedCount`, `pairingClosed`, `windowExpiresAt`, `burned`, `sessionActive`, `closed`,
`reason` and `port`.

## Routes

All routes first pass the Host allow-list and the `Sec-Fetch-Site` check. Except for
`GET /?k=`, `GET /open` and the assets/page routes noted below, a valid session cookie is
required.

| route                                                                            | method | auth    | behaviour                                                                                                                                                                                           |
| -------------------------------------------------------------------------------- | ------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/`                                                                              | GET    | none    | With `?k=<pairKey>`: pairing (below). Without `k`: the page when paired, else 403 `pair link required`.                                                                                             |
| `/open`                                                                          | GET    | none    | `{open, until}` only; no host/title/site/key. `open` is true when the gate reports `state == "unlocked"`; `until` is its `expiresAt` or `null`. Always 200 (gate down = `{open:false,until:null}`). |
| `/finish`                                                                        | GET    | session | 302 to `config.doneRedirect` when configured and safe, else a neutral "You can close this window." page. Never a hard-coded app scheme.                                                             |
| `/assets/...`                                                                    | GET    | session | Exact lookup in the page module's `assets` map. Unknown assets 404.                                                                                                                                 |
| `/frame`, `/status`                                                              | GET    | session | Proxied to `GET /<phoneToken>/<route>`. Only `content-type`, `x-vw`, `x-vh` are relayed.                                                                                                            |
| `/mode`                                                                          | GET    | session | `{enrolled, passkey}`; `passkey` is `{credentialId, rpId, prfSalt}` or `null`, never the wrapped key.                                                                                               |
| `/enroll`                                                                        | GET    | session | `{secret, uri}` while enrollment is open (neither `totp.enc` nor `profile.vault` exists) and not locked out; else 404/403. The secret lives in memory only.                                         |
| `/unlock`                                                                        | POST   | session | Code + passphrase vault unlock (below).                                                                                                                                                             |
| `/enroll`                                                                        | POST   | session | First-run enrollment (below).                                                                                                                                                                       |
| `/passkey-add`                                                                   | POST   | session | Add a passkey; requires a fresh TOTP code **and** the passphrase.                                                                                                                                   |
| `/passkey-unlock`                                                                | POST   | session | PRF unlock; forwards only the unwrapped 32-byte vault key.                                                                                                                                          |
| `/passkey-remove`                                                                | POST   | session | Delete `passkey.enc`; requires code + passphrase.                                                                                                                                                   |
| `/tap`, `/type`, `/key`, `/scroll`, `/goto`, `/back`, `/done`, `/login`, `/lock` | POST   | session | Proxied to the gate. `done` with upstream 200 closes pairing for the rest of the process.                                                                                                           |
| anything else                                                                    | any    | –       | 404 (known path with wrong method: 405).                                                                                                                                                            |

No other route is proxied. In particular `snap`, `text`, `probe`, `cookies`, `storage`,
`fetch`, `nav`, `close`, `pair` and `unlock-vaultkey` are not reachable through the UI
server, even with a session.

`config.doneRedirect` is validated when the config loads (`src/config.mjs` →
`src/config-redirect.mjs`): it must be a parseable URL of at most 2048 characters with no
userinfo and no whitespace or control characters, a host that is present and **not** loopback
(no `localhost`/`*.localhost`, `127.0.0.0/8`, `::`, `::1` or IPv4-mapped loopback), and no
executable, browser-internal or plain-text scheme (`javascript:`, `data:`, `blob:`, `file:`,
`about:`, `chrome:`, `chrome-extension:`, `edge:`, `brave:`, `moz-extension:`, `resource:`,
`view-source:`, `vbscript:`, `ftp:`, `ftps:`, `http:`, `ws:`, `wss:`, `intent:`, `mailto:`,
`tel:`, `sms:`) is refused. Custom app schemes (for example `myapp://done`) and public
`https://` URLs are allowed.
The phone client opens the value after Done; `/finish` re-checks it before redirecting.

### Host, Sec-Fetch, Origin and body checks

1. **Host**: `hostAllowed()` compares the lowercased `Host` header with `boot.uiHosts`.
   An entry with a port matches only that exact `host:port`; an entry without a port matches
   the bare host or the host at the port this server actually listens on (never another
   port). Failure: `421`. This is the DNS-rebinding guard.
2. **Sec-Fetch-Site** (legacy rule): when present it must be `same-origin` or `none`;
   otherwise `403`.
3. **URL**: origin-form only (`/...`), at most 2048 characters, no `//` prefix, no encoded
   separators (`%2f`, `%5c`, `%00`) and no raw backslash. The route is the first path
   segment; extra segments are 404.
4. **POST**: `Origin` must be exactly `https://<Host>`; the legacy `http://<Host>` form is
   accepted **only** when `config.remote.mode === "none"` (loopback test hook). Then
   `Content-Type` must match `application/json`. Errors: 403 / 415.
5. **Body**: at most 4096 bytes, enforced for both declared `Content-Length` and chunked
   bodies. Over-limit: `413`.
6. **Connection bounds**: `maxHeaderSize` 16 KiB, `maxHeadersCount` 100,
   `headersTimeout` 10 s, `requestTimeout` 20 s, `keepAliveTimeout` 5 s,
   `server.setTimeout(30 s)` for sockets that never finish their first request (on Node 24 the
   header/request timeouts alone do not reap them), and `maxConnections` 64.

Every response — page, JSON, proxied frame, redirect, 404, 421, 500 — is written through
`security-headers.mjs`, so these headers are always present:

```
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self';
  img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none';
  form-action 'self'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Cache-Control: no-store
```

The CSP is the exact policy the phone page (task W1j) is built for: no inline script/style,
no external origins, same-origin fetch and assets only.

## Pairing

- The pairing key is compared with a constant-time digest comparison.
- The link works `config.ui.maxPairings` times (default **1**, first pairing wins) within
  `config.ui.pairWindowMin` minutes (default 15) of process start. A wrong key never consumes
  a use. The reservation is counted before the async gate call, so concurrent requests cannot
  exceed the limit; a failed gate call rolls the reservation back.
- Every successful pairing first calls the gate's `POST /<phoneToken>/pair`, which re-locks
  the agent routes. If that call fails, no session is issued.
- A new pairing replaces the previous session value; only one session exists at a time.
- `Set-Cookie: s=<24 random bytes hex>; HttpOnly; Secure; SameSite=Strict; Path=/;
Max-Age=14400`.
- A successful `/unlock` or `/passkey-unlock`, a proxied `done` with 200, or a lockout burn
  sets `pairingClosed` permanently for the process.

```mermaid
sequenceDiagram
  participant P as Phone
  participant U as UI server
  participant G as Gate (127.0.0.1)
  P->>U: GET /?k=<pairKey>
  alt session cookie already valid
    U-->>P: 302 / (no new cookie)
  else pairing closed / window expired / uses exhausted / wrong key
    U-->>P: 403 pair link expired or already used
  else allowed
    U->>G: POST /<phoneToken>/pair
    G-->>U: 200 (agent routes re-locked)
    U-->>P: 302 / + Set-Cookie s=... HttpOnly; Secure; SameSite=Strict; Max-Age=14400
  end
  P->>U: GET / (cookie)
  U-->>P: 200 phone page + CSP/nosniff/no-referrer/no-store
  P->>U: POST /unlock {code, passphrase, sites} (Origin + application/json)
  U->>U: lockout -> shapes -> open totp.enc -> verify TOTP -> persist counter -> derive vault key -> pad
  U->>G: POST /<phoneToken>/unlock-vaultkey {vaultKey: base64, sites}
  G-->>U: 200
  U-->>P: 200 {ok:1}; pairingClosed = true
```

## Vault gate

Files (written only through the frozen vault module): `totp.enc` (RTOT1, own scrypt salt),
`profile.vault` (RVLT1, AAD tag `profile`, its own salt), `passkey.enc` (plain JSON wrap,
no secret of its own), `lockout.json`.

### Enroll

`GET /enroll` returns a base32 secret (generated once per process from the injected `rng`)
and an `otpauth://totp/tapin:session-vault?...&issuer=tapin` URI. Nothing is written until
the first code verifies. Enrollment is closed when either file already exists, so deleting
`totp.enc` cannot silently replace a saved profile. While locked out it answers 403.

`POST /enroll {code, passphrase, passphrase2}`: passphrase policy is 20–256 characters, no
whitespace, at least three of lowercase/uppercase/digit/symbol. A weak or mismatched
passphrase is `400 {"error":"weak"}` and is **not** counted as an unlock failure. A wrong
code counts one failure, is padded to 2500 ms, and answers `403 {"error":"no"}`. On success
it writes `totp.enc` and then an empty `profile.vault`; a failed profile write rolls the TOTP
file back. Store errors answer `500 {"error":"store"}`.

### Unlock (code + passphrase)

Order is fixed: lockout check → shape check → decrypt `totp.enc` with the passphrase →
`verifyTotp` (current step ±1, replay guard against the persisted `lastCounter`) → persist
the new counter atomically **before** forwarding → decrypt `profile.vault` with the
passphrase to obtain the 32-byte vault key → `POST /<phoneToken>/unlock-vaultkey
{vaultKey: base64, sites}`; the key buffer is zero-filled in a `finally`. The raw passphrase
never leaves the UI process. A wrong passphrase is indistinguishable from a wrong code: one
failure, the same `403 {"error":"no"}`, the same padding. Every local answer (success and
failure) is padded to 2500 ms from request start using the injected clock and `sleep`, so
tests do not wait in real time.

`gateBusy` serialises local vault operations; a concurrent attempt is refused without
counting. An already-active lockout is refused without counting another failure. Three
consecutive counted failures start the persistent exponential lockout (`lockout.json`) and
burn the pairing: the session is cleared, pairing closes, and the process closes the server
so the supervisor stops the stack.

### Passkeys

`passkey.enc` is plain JSON by design: `{v, credentialId, rpId, prfSalt, wrap, counter,
createdAt}`. The wrap is the 32-byte vault key under
`HKDF-SHA256(PRF output, prfSalt)` + AES-256-GCM with AAD `RPK1`; the vault module owns
those formats and this server never re-implements the crypto.

- `POST /passkey-add` requires a fresh TOTP code **and** the passphrase and requires that
  `profile.vault` exists. It verifies and persists the TOTP counter, decrypts the profile to
  obtain the real vault key (proving the passphrase opens the vault), derives the wrapping
  key and writes `passkey.enc`. `rpId` must equal the request's hostname.
- `POST /passkey-unlock {prfOutput, sites, counter?}` derives the wrapping key, unwraps the
  vault key and forwards only `{vaultKey: base64, sites}` to
  `POST /<phoneToken>/unlock-vaultkey`. A wrong PRF is one generic failure with the same
  error and lockout accounting as a wrong code. The WebAuthn assertion counter is recorded
  but advisory (no public key is held server-side).
- `POST /passkey-remove {code, passphrase}` verifies both factors (replay-guarded), then
  deletes `passkey.enc` and its backup.

The WebAuthn-side constants (`rp.name = "tapin"`, user id `tapin-vault-passkey-v1`, `prf.eval`
for assertions, enrollment before unlock) are page/client constants owned by task W1j; the
server cannot see or enforce them, but it does pin the stored `rpId` to the request host.
PRF output, passphrase, codes, TOTP secret and vault keys are never logged or returned;
scratch buffers are zero-filled in `finally` blocks.

## What an attacker on the tailnet can and cannot do

Assumption: the attacker can reach the UI server through the supervisor's `tailscale serve`
mapping, but has no access to the machine's filesystem or process memory. Same-OS-user
processes are explicitly out of scope (they can read the vault files and call loopback
ports directly).

**Can:**

- Call `GET /open` without a session and learn whether an unlock window is open and its
  expiry (`{open, until}`). This is a deliberate presence probe and reveals nothing else.
- If the pairing link is relayed to them (or leaks) and the window is still open and no one
  paired first: win the single pairing and then drive the phone role — see the streamed
  frame, tap/type/scroll, press Done. That is the owner's role by design; the mitigations
  are one use by default, the 15-minute window, first pairing wins, and every pairing
  re-locking the agent routes. A successful unlock or Done closes pairing for good.
- Guess the TOTP/passphrase at `/unlock`: every attempt is serialised and padded to ~2.5 s;
  three consecutive failures start the persistent lockout (15 min × 2^k, capped at 24 h) and
  burn the pairing, stopping the stack. They get the same generic 403 for every failure and
  cannot tell a wrong code from a wrong passphrase or a wrong PRF.
- Fetch the page assets and page after pairing (they already hold the session at that point).

**Cannot:**

- Reach the page, `/frame`, `/status`, `/mode`, `/enroll`, `/unlock`, `/passkey-*`,
  `/finish` or assets without the session cookie. The cookie is 24 random bytes, compared
  constant-time; a new pairing replaces it, and a lockout clears it.
- Proxy arbitrary routes to the gate: only the ten phone routes are forwarded, always with
  the UI's phone token. Agent routes (`snap`, `text`, `cookies`, `close`, ...) are not
  reachable through the UI at all.
- Call the gate directly: it binds `127.0.0.1` only.
- CSRF a paired browser: POSTs require the exact `Origin`, a JSON content type, and the
  `SameSite=Strict` cookie. Cross-site `Sec-Fetch-Site` is refused as well.
- DNS-rebind: the `Host` header must match `boot.uiHosts` exactly (case-insensitive,
  port-aware) before any routing.
- Exfiltrate secrets from responses or logs: `/open` returns two fields, `/mode` returns no
  wrap, failures return `{error:"no"}`, and logs never contain codes, passphrases, PRF
  output, vault keys, TOTP secrets, cookies or the pairing key.
- Exhaust memory or hold a socket forever: URL/header/body limits, header/request timeouts
  and keep-alive bounds are enforced.
- Pair after Done/unlock, after the pair window, or after `maxPairings` uses.

Residual limits: `/open` is an unauthenticated (Host-gated) oracle by design; a Tailscale
ACL that exposes the server to untrusted tailnet members weakens every other control. The
`Secure` cookie requires HTTPS in a real browser, so the intended deployment is the
`tailscale serve` HTTPS mapping (the plain-`http://127.0.0.1` origin hook exists for tests).
