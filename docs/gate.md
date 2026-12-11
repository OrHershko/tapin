# The gate (browser session server)

The gate owns the browser window and the encrypted profile. It listens on
`127.0.0.1` only, exposes the v0.1 route set from PLAN §5.5 and is driven by
two roles with two distinct tokens. The phone UI server proxies the phone routes; the agent
calls the gate directly with the agent token.

This document describes the v0.1 implementation in `src/gate/`. The route table at the end
is generated from `src/gate/routes.mjs`; do not edit it by hand.

## Boot protocol (PLAN §5.7)

The supervisor spawns `src/gate/main.mjs` and writes exactly one JSON line to its stdin:

```json
{
  "role": "gate",
  "config": { "...": "resolved Config (§5.1)" },
  "secrets": { "agentToken": "<24-64 hex>", "phoneToken": "<24-64 hex>" },
  "sites": ["<site-id>"],
  "startSite": "<site-id>",
  "vaultDir": "<absolute path>",
  "outDir": "<absolute path>"
}
```

`src/gate/boot.mjs` is a hand-written validator: unknown keys are rejected at every level,
the two tokens must be distinct, every site id must be known to the registry and `startSite`
must be one of `sites`. An invalid message exits with code 2 before any socket is opened.

The first stdout line is `{"event":"ready","port":<n>}`. Stdout carries only that event and
`{"event":"stopped","reason":"..."}`; logs go to stderr as JSON lines through
`src/logger.mjs`. EOF on stdin after a successful boot means the supervisor died: the gate
saves the vault, zeroes the key material, closes the browser and exits with code 0.

## Modules

| module                  | responsibility                                                          |
| ----------------------- | ----------------------------------------------------------------------- |
| `main.mjs`              | stdin/stdout protocol, exit codes, lazy real-engine construction        |
| `boot.mjs`              | hand-written boot-message validator                                     |
| `index.mjs`             | `startGate(boot, deps)`, registry load, listen, `getState()`            |
| `wiring.mjs`            | assembles state, frames, timers, unlocker and runtime                   |
| `state.mjs`             | phase, selection, counters and key handles                              |
| `routes.mjs`            | the single route table, derived sets and the gate decision              |
| `server.mjs`            | route handlers on top of the engine `Session`                           |
| `connection-limits.mjs` | socket/header/request timeouts, keep-alive and max connections          |
| `http.mjs`              | body/response plumbing and the request pipeline                         |
| `unlock.mjs`            | decrypt, select, launch, restore, commit                                |
| `lifecycle.mjs`         | merge-save and idempotent shutdown                                      |
| `tokens.mjs`            | constant-time token compare and role resolution                         |
| `frames.mjs`            | 300 ms frame reuse and one-in-flight throttle                           |
| `timers.mjs`            | TTL, idle, unlock-window and periodic-save timers                       |
| `credential-access.mjs` | one-site credential scope and the in-memory reqlog                      |
| `page.mjs`              | the optional `session.page` helpers (probe, storage, fetch, tap, title) |

The browser engine, navigation guard and PAC are owned by `src/gate/engine/*`,
`src/gate/guard.mjs` and `src/gate/pac.mjs`; the gate calls them and never names an engine.

## State machine

```mermaid
stateDiagram-v2
    [*] --> locked
    locked --> unlocking: POST unlock / unlock-vaultkey
    unlocking --> locked: decrypt/launch failure or pair
    unlocking --> unlocked: key + selection + browser committed
    unlocked --> unlocked: done (agent opens) / login (agent re-locks)
    locked --> locked: pair (generation++)
    locked --> [*]: lock / close / ttl / idle
    unlocked --> [*]: lock / close / ttl / idle / unlock window
```

- `locked` has no browser session, no selection and no key.
- `unlocking` is internal only: the wire state stays `locked`, concurrent unlocks are
  refused with `403 {"error":"no"}`, and a pairing during launch aborts the unlock.
- `unlocked` keeps the derived key and the full decrypted profile for merge-on-save. The
  agent is `open` only after Done. A restored session sets `loggedIn` for the phone, but it
  never opens an agent route on its own.
- `done` saves the vault (merge), counts the press and opens the agent routes.
- `login` closes the agent routes again (manual credential typing) without touching the
  unlock window.
- Shutdown bounds the vault save and the browser close to 8 seconds each (tests inject a
  smaller `shutdownTimeoutMs`). A hung engine logs a warning naming the step; the keys are
  still zeroed, the other step is still attempted and `stopped` is still emitted.

## Route table

Roles: **P** = phone token, **A** = agent token, **P/A** = either. `200` means the gate let
the request through to the handler; handler-specific responses (for example
`pair` after unlock returning `403 pairing closed`, or `goto` returning `400 site`) are
described in the Behaviour column.

<!-- BEGIN ROUTE TABLE (generated by scripts/gen-route-table.mjs) -->

| Route             | Method | Role | Locked     | Unlocked, agent locked | Unlocked, agent open | Behaviour                                                                    |
| ----------------- | ------ | ---- | ---------- | ---------------------- | -------------------- | ---------------------------------------------------------------------------- |
| `frame`           | GET    | P    | 403 locked | 200                    | 200                  | JPEG + x-vw/x-vh; polling does not refresh idle                              |
| `status`          | GET    | P/A  | 200        | 200                    | 200                  | Both roles in every state; does not refresh idle                             |
| `snap`            | GET    | A    | 403 locked | 403 locked             | 200                  | 403 locked until the agent is open                                           |
| `text`            | GET    | A    | 403 locked | 403 locked             | 200                  | Current URL (query stripped) + text, at most 8000 chars                      |
| `probe`           | GET    | A    | 403 locked | 403 locked             | 200                  | Geometry/focus only, never field values                                      |
| `nav`             | POST   | A    | 403 locked | 403 locked             | 200                  | 400 host not allowed unless the active policy allows the URL                 |
| `close`           | POST   | A    | 200        | 200                    | 200                  | 200 then orderly shutdown; works while locked                                |
| `click`           | POST   | A    | 403 locked | 403 locked             | 200                  | Only with agent.input                                                        |
| `insert`          | POST   | A    | 403 locked | 403 locked             | 200                  | Only with agent.input; real key events, never submits, max 6000 chars        |
| `cookies`         | GET    | A    | 403 locked | 403 locked             | 200                  | Only with agent.unsafeCredentialAccess; one dev-scope site                   |
| `storage`         | GET    | A    | 403 locked | 403 locked             | 200                  | Only with agent.unsafeCredentialAccess; current page origin only             |
| `reqlog`          | GET    | A    | 403 locked | 403 locked             | 200                  | Only with agent.unsafeCredentialAccess; in-memory metadata only              |
| `fetch`           | POST   | A    | 403 locked | 403 locked             | 200                  | Only with agent.unsafeCredentialAccess; replay in page, body capped at 20 KB |
| `tap`             | POST   | P    | 403 locked | 200                    | 200                  |                                                                              |
| `type`            | POST   | P    | 403 locked | 200                    | 200                  | Text at most 200 chars; never echoed or logged                               |
| `key`             | POST   | P    | 403 locked | 200                    | 200                  |                                                                              |
| `scroll`          | POST   | P    | 403 locked | 200                    | 200                  |                                                                              |
| `back`            | POST   | P    | 403 locked | 200                    | 200                  |                                                                              |
| `goto`            | POST   | P    | 403 locked | 200                    | 200                  | 400 site unless a selected registry id; never a free URL                     |
| `done`            | POST   | P    | 403 locked | 200                    | 200                  | Saves the vault (merge) and opens the agent routes                           |
| `login`           | POST   | P    | 403 locked | 200                    | 200                  | Manual-login mode: re-locks the agent routes                                 |
| `pair`            | POST   | P    | 200        | 200                    | 200                  | Re-locks; 403 pairing closed after unlock                                    |
| `unlock`          | POST   | P    | 200        | 200                    | 200                  | 403 no unless locked; the gate derives the key from the passphrase           |
| `unlock-vaultkey` | POST   | P    | 200        | 200                    | 200                  | 403 no unless locked; the UI forwards the 32-byte vault key                  |
| `lock`            | POST   | P    | 200        | 200                    | 200                  | 200 then orderly shutdown; saves first when unlocked                         |

<!-- END ROUTE TABLE -->

Regenerate after changing `src/gate/routes.mjs`:

```sh
node scripts/gen-route-table.mjs
```

`test/gate/docs.test.mjs` fails when the committed table and the generated table differ.

## Auth and route gates (I2)

- The first path segment is the token; the second is the route. An unknown token answers
  `404` `text/plain` `not found`. Both role comparisons run before the answer and use
  `crypto.timingSafeEqual` over equal-length padded buffers, so an unknown token costs the
  same work as a token that matches one role.
- The route table is the only source of role/method/state decisions. The phone set, the
  locked-OK set and the pre-unlock set are derived from it.
- `status` and `close` are the only agent routes that work in every state. All other agent
  routes answer `403 {"error":"locked"}` until Done. A restored session alone is not enough;
  the owner must always press Done.
- `status` masks `host` and `title` as empty strings for the agent until Done, so an agent
  cannot observe the page the owner is typing credentials into. While the agent gate is
  closed, `taps` and `loggedIn` are masked too (`taps: 0`, `loggedIn: false`): the live tap
  count can reveal e.g. how many digits were entered on an on-screen keypad. The phone role
  keeps the full status; the JSON shape is unchanged for both roles.
- `click`/`insert` exist only when `agent.input` is on; `cookies`/`storage`/`reqlog`/
  `fetch` exist only when `agent.unsafeCredentialAccess` is on. A disabled route answers
  exactly like an unknown route (`404 {"error":"route"}`).
- Method handling follows the documented wire format: POST on a GET-only route is
  `404 route`; any other wrong method is `405 method`.

## Server hardening

`src/gate/server.mjs` applies one set of connection limits: a 10 s socket/headers timeout
(so a stalled partial request line is reaped), a 20 s request timeout, a 5 s keep-alive and
at most 64 concurrent connections. Tests inject a smaller `connectionTimeoutMs` through
`startGate` deps.

## Removed routes (PLAN §5.5 ruling)

`apiget`, `auth`, `headers`, `reqkeys`, `captures`, the `index.jsonl` / `NNNN.json` capture
files, `api_log.jsonl`, the request-header capture and the in-gate phone page
(`GET /<phoneToken>/`) are intentionally gone. The opt-in `fetch` route replaces the
owner's need for `apiget`; the other routes hard-coded one site's API and widened the
attack surface.

## Navigation and browser guard (I4)

- `nav` and phone `goto` both call `evaluateNavigation` with the active `GuardPolicy` before
  touching the session. `goto` accepts only a selected registry site id — never a free URL.
- The policy contains the selected sites' hosts, their SSO hosts and their families only.
  It is rebuilt for every unlock and starts empty while locked.
- The engine installs the real guard (PAC for Camoufox, route + CDP for Chromium) from the
  same policy at launch, before the restored session is used.
- Requests are classified in three kinds: main-frame navigation (`evaluateNavigation`),
  iframe document (`evaluateFrameDocument`) and subresource (`evaluateRequest`). An iframe
  document must be `https:` to a public host (`http:` documents are denied); it is not
  restricted to the selected sites, because SSO widgets legitimately live on other public
  hosts. Local documents keep the existing rules: `about:blank`, `data:`, and `blob:` with
  an https public origin embedded in the URL. Subresources keep the documented rule: plain
  `http:` to public hosts plus `data:`/`blob:`. See `docs/engines.md` for the full table.

## Credential scope (unsafeCredentialAccess)

When enabled, the scope is ONE site: `startSite` if selected, else the first selected site
(the single-site scope rule).

- `cookies` filters the context cookies by that site's family.
- `storage` returns the current page's localStorage/sessionStorage only when the page origin
  belongs to that site.
- `reqlog` is an in-memory ring of at most 300 request-metadata entries (URL without query,
  query-parameter NAMES, header NAMES, body KEYS). It is never written to disk, never
  contains header or body values, records nothing until the owner pressed Done, and is
  cleared at shutdown. This deliberately drops the old `dev_log.jsonl` file.
- `fetch` replays a request from inside the page with `credentials: "include"`, allowlisted
  hosts only, and caps the response body at 20 KB.
- Startup logs the `securityWarnings` banner when the flag is on.

## Logging and errors (I9)

All library output goes through the injected logger; no module writes to the console. The
`insert`/`type` text, cookie values, header values, passphrase, tokens and vault key are
never logged. Token comparisons and key handling live in `tokens.mjs`, `unlock.mjs` and
`lifecycle.mjs`.

Typed errors map to documented responses:

| error                | response                                              |
| -------------------- | ----------------------------------------------------- |
| `LockedError`        | `403 {"error":"locked"}`                              |
| `GuardError`         | `400 {"error":"host not allowed"}`                    |
| vault/unlock failure | `403 {"error":"no"}`                                  |
| unexpected           | `500 {"error":"<message, max 120 chars>"}` (no stack) |

## Tests

`test/gate/` uses `FakeEngine` (real HTTP server on an ephemeral port), real vault code in a
temp dir and the committed vault/site fixtures. It covers the boot validator, constant-time
tokens, the full route x state x role matrix, state transitions, frame throttling,
TTL/idle/unlock-window timers with an injected scheduler, the unlock-vaultkey path, save
merge, the phone/agent actions, credential scoping, the no-secrets logging test, the
stdin/stdout protocol and the generated route table.

Coverage target: at least 85% lines on `src/gate/{state,routes,server,tokens,timers,boot,
credential-access}.mjs` (`npm run coverage`).
