# Architecture

One page. The detailed documents are linked at the end; this page does not repeat their tables.

`tapin` is three processes started by one command, plus an encrypted vault on disk and a
navigation guard inside the browser:

```mermaid
flowchart LR
    CLI["tapin start (supervisor, foreground)"] --> GATE["gate child<br/>127.0.0.1:9340<br/>owns browser + vault writes"]
    CLI --> UI["ui child<br/>127.0.0.1:9341<br/>phone page + pairing"]
    CLI -. optional .-> TS["tailscale serve child<br/>https://dns:8445 → ui"]
    AGENT["agent / MCP client"] -->|"agent token in path"| GATE
    PHONE["owner phone"] -->|"pair link + session cookie"| UI
    UI -->|"proxies phone routes only<br/>with phone token"| GATE
    GATE --> ENG["engine session<br/>camoufox (default) or chromium"]
    ENG --> GUARD["guard: public https hosts only<br/>main frame = selected sites + SSO"]
    GATE --> VAULT["vault dir (0700)<br/>profile.vault, totp.enc,<br/>passkey.enc, lockout.json"]
```

## Processes

- **Supervisor** (`tapin start`, `src/run/supervisor.mjs`): validates config and sites, mints
  the tokens, spawns the gate then the UI (secrets travel only in a one-line JSON boot message
  on the child's stdin, never in argv or env), optionally runs the `tailscale serve` mapping,
  writes `run/pair_link.txt`, `run/stack.json` and `run/agent.token`, prints
  `READY pair_link_file=<path>`, and stops everything when any child exits, on a signal, or
  when nobody pairs within `ui.pairWindowMin`. See [supervisor.md](supervisor.md).
- **Gate** (`src/gate/`, binds `127.0.0.1:9340`): owns the browser session, the state machine
  and the vault writes. Route table, roles and locked-gate rules: [gate.md](gate.md),
  [api.md](api.md).
- **UI server** (`src/ui/`, binds `127.0.0.1:9341`): serves the phone page, runs pairing and
  the vault gate (TOTP/passphrase/passkey), proxies a fixed phone allow-list to the gate. See
  [ui-server.md](ui-server.md), [ui-page.md](ui-page.md).

## Engine interface

The gate never names a browser. It builds a `GuardPolicy` and calls
`launch({ profileDir | storageState, fingerprint, guard }) -> Session` on the configured
engine (`camoufox` default, `chromium`, `fake` for tests). A `Session` exposes `goto`, `back`,
`screenshot`, `text`, `click`, `type`, `press`, `scroll`, `currentUrl`, `storageState`,
`cookies`, `onRequest`, `close`. See [engines.md](engines.md) and
`src/gate/engine/types.mjs`.

## Vault

`<home>/vault/` (mode 0700): `profile.vault` (AES-256-GCM, key = scrypt(passphrase), AAD tag
`profile`), `totp.enc` (same cipher, different salt), `passkey.enc` (plain JSON holding the
32-byte vault key wrapped under the passkey PRF), `lockout.json`. Atomic writes keep a `.bak`.
The passkey unwraps the key obtained from decrypting `profile.vault`; the TOTP key is never
the vault key. See [threat-model.md](threat-model.md#36-vault-crypto-legacyremote_vaultmjs) and
`src/vault/`.

## Guard

Installed by the engine before the first request (PAC data URL for Camoufox, Playwright route +
CDP for Chromium): HTTPS only, public resolved addresses only — no loopback, LAN, IP literals,
`file:`, or tunnel hosts — and the main frame additionally restricted to the selected sites'
hosts plus their SSO hosts. Popups are closed, service workers blocked. See
[engines.md](engines.md#navigation-guard) and [threat-model.md](threat-model.md#35-navigation-guard-browser-confinement).

## Two roles, two tokens

- **Agent token**: reaches the gate directly as `/<agentToken>/<route>`; routes `status`, `snap`,
  `text`, `probe`, `nav`, `close` (plus `click`/`insert` with `agent.input`, and
  `cookies`/`storage`/`reqlog`/`fetch` only with `agent.unsafeCredentialAccess`). Until Done,
  everything except `status`/`close` is `403 {"error":"locked"}`.
- **Phone token**: used by the UI server to proxy the phone routes; the owner reaches the UI
  with the one-use pairing key `?k=` and a session cookie. The agent can never call
  `pair`/`unlock`/`done`.

## State machine

```
locked --> unlocked: successful unlock (passphrase or passkey) + site selection + browser launch
unlocked --> done: owner presses Done (vault saved, agent routes open)
unlocked --> locked: login (manual credential typing re-locks the agent routes)
any --> stopped: lock / close / ttl / idle / pair-window expiry / any child exit
```

The wire states and the full route x state table are in [gate.md](gate.md). Timers: hard unlock
window `unlockMin` (30 min), idle `idleMin` (15 min, real actions only), total `ttlMin`
(30 min).

## Documents

- [quickstart.md](quickstart.md) — run it in five minutes.
- [configuration.md](configuration.md) — every key, env var, flag, defaults.
- [remote-access.md](remote-access.md) — Tailscale Serve / Cloudflare Tunnel recipes.
- [sites.md](sites.md) — writing `sites/<id>.json`.
- [supervisor.md](supervisor.md) — process model, boot protocol, shutdown.
- [gate.md](gate.md) — route table, state machine, guard wiring.
- [ui-server.md](ui-server.md), [ui-page.md](ui-page.md) — phone side.
- [engines.md](engines.md) — engine interface and guard details.
- [mcp.md](mcp.md) — MCP tools and CLI client.
- [api.md](api.md) — legacy wire contract (ground truth from `legacy/`).
- [threat-model.md](threat-model.md) — assets, actors, mitigations, residual risks.
