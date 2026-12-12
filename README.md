# tapin

A human gate for authenticated agent browser sessions.

`tapin` is for one person on their own machine whose AI agent keeps hitting login, 2FA or
CAPTCHA walls. The agent drives a browser; when only you can do the next step, you open a
short-lived link on your phone, unlock an encrypted session vault, do that one step in the
streamed browser, press Done, and the agent continues in the same session.

It is not a scraper, a stealth tool, a CAPTCHA solver, a proxy rotator, a multi-tenant service, and it does not bypass detection.

The default browser engine is Camoufox, which keeps a stable device identity per profile
across runs. Passkey unlock is tested only with 1Password passkeys in iOS Safari; TOTP +
passphrase always works.

## How it works

1. The agent drives the browser through the gate (MCP tools or the HTTP API). When it hits a
   step only you may do, its tools return `NEEDS_HUMAN: ...` instead of failing.
2. You open the pairing link on your phone. The link lives in `<home>/run/pair_link.txt` (only
   its path is printed, on the `READY pair_link_file=<path>` line); it is one-use by default
   and expires after 15 minutes.
3. You unlock the encrypted session vault with a passkey or with TOTP + passphrase.
4. You do that one step in the streamed browser on the phone and press Done.
5. The agent continues in the same session. The session is stored encrypted in the vault, so
   later runs need no site login — but every window needs your unlock.

```mermaid
sequenceDiagram
    autonumber
    participant A as Agent
    participant G as Gate (127.0.0.1)
    participant U as UI server
    participant P as Owner phone
    A->>G: drive the browser (MCP tools)
    G-->>A: 403 {"error":"locked"}
    A-->>P: surface NEEDS_HUMAN text
    P->>U: open pair link ?k=... (once, 15 min window)
    U-->>P: phone page + session cookie
    P->>U: POST /unlock (passkey or TOTP + passphrase)
    P->>U: do the step (tap, type, scroll, goto)
    P->>U: POST /done
    U->>G: proxy done (vault saved encrypted)
    A->>G: continue in the same session
    G-->>A: 200 page data
```

## Install

Requires Node.js >= 22. From a clone of this repository:

```sh
git clone https://github.com/OrHershko/tapin tapin
cd tapin
npm ci
npm link        # optional: puts `tapin` on your PATH
```

Without `npm link`, run the CLI as `node src/cli/index.mjs <command>`. The default engine's
browser (Camoufox) is downloaded on first launch if missing; when `camoufox-js` is installed,
pre-fetch it with `npx camoufox-js fetch`.

`camoufox-js` is an **optional** dependency: its transitive `better-sqlite3` package would
otherwise run a source build under `npm ci`, and that build needs Visual Studio Build Tools on
Windows. `playwright-core` (the Chromium engine) is a normal dependency and is always
installed.

- Plain `npm ci` installs both engines on Linux, macOS and Windows. `better-sqlite3` ships
  prebuilt binaries; the lockfile records its `"gypfile": false` metadata explicitly because
  npm otherwise synthesises `node-gyp rebuild` for `npm ci` and fails on Windows without MSVC.
- If the optional package is skipped (e.g. `npm ci --omit=optional`, a regenerated lockfile,
  or an unsupported platform), the Chromium engine still works. Use
  `npm ci --ignore-scripts` (installs every package without running dependency lifecycle
  scripts) or `npm install`, or run with `--engine chromium`.
- `--ignore-scripts` means no `preinstall`/`install`/`postinstall`/`prepare` scripts run at
  all; nothing in this dependency tree needs one at runtime, but it is a global switch.

## Quick start

```sh
tapin start --site example   # prints READY pair_link_file=<path>, then runs until stopped
tapin status                 # prints the stack status JSON
tapin close                  # stops the whole stack
```

Open the link from `pair_link.txt` in a browser (on this machine by default; from a phone via
Tailscale — see [Remote access](docs/remote-access.md)). On first run you enroll (TOTP secret
into your authenticator + a passphrase), then unlock, do the step, press Done.

Register the MCP server so your agent can use it (see [docs/mcp.md](docs/mcp.md)):

```json
{
  "mcpServers": {
    "tapin": {
      "command": "tapin",
      "args": ["mcp"]
    }
  }
}
```

## Security model

- Two roles, two tokens: the agent token reaches only the gate on `127.0.0.1:9340`; the phone
  token reaches the UI server, which proxies only the phone routes. See
  [docs/threat-model.md](docs/threat-model.md#7-roles-and-agent-locking).
- Until you press Done, every agent route except `status` and `close` answers
  `403 {"error":"locked"}`. See [docs/gate.md](docs/gate.md).
- The pairing link is one-use by default and valid 15 minutes; the UI checks the `Host` header
  against an allow-list, POSTs require the exact `Origin` + JSON, and the session cookie is
  `HttpOnly; Secure; SameSite=Strict`. See
  [docs/threat-model.md](docs/threat-model.md#5-pairing-link).
- The vault is AES-256-GCM under a scrypt-derived key; unlock needs TOTP + passphrase or a
  passkey, three wrong attempts start a persistent lockout, and the unlock window is a hard
  30-minute stop. See [docs/threat-model.md](docs/threat-model.md#9-vault-crypto-and-lockout).
- The browser guard allows only public HTTPS hosts — no loopback, LAN, IP literals or tunnel
  hosts — and the main frame only to the selected sites' hosts plus their SSO hosts. See
  [docs/engines.md](docs/engines.md#navigation-guard).
- No telemetry, no accounts. The only network calls are to the sites you open, plus the
  one-time Camoufox browser download on first launch when it is missing. Logs never contain
  tokens, cookies, passphrases or the pairing key. See
  [docs/threat-model.md](docs/threat-model.md#11-capture-and-log-hygiene).

## Configuration

All keys, defaults, env vars and flags: [docs/configuration.md](docs/configuration.md). The
config file is `<home>/config.json` by default; precedence is defaults < file < `TAPIN_*` env
< CLI flags.

## Remote access

Localhost only by default. To use a phone, use Tailscale Serve (`remote.mode:
"tailscale-serve"`) or point your own tunnel at `http://127.0.0.1:<ui.port>`:
[docs/remote-access.md](docs/remote-access.md).

## Requirements

- Node.js >= 22 (`engines` in `package.json`).
- Linux, macOS and Windows: the CI suite (`.github/workflows/ci.yml`) runs `npm ci` and
  `npm run check` on ubuntu-latest, windows-latest and macos-latest with Node 22 and 24. Other
  platforms are not yet tested.
- A browser for the engine: Camoufox (default) or Playwright Chromium (`--engine chromium`).
- The default Camoufox engine is the optional `camoufox-js` package. Plain `npm ci` installs
  it, using `better-sqlite3`'s shipped prebuilt binary; no compiler is needed. If an install
  skips optional dependencies, the Chromium engine still works and engine creation for
  Camoufox fails with a `ConfigError` that names `camoufox-js` and suggests `--engine
chromium`; it never crashes with a bare module-not-found stack trace.

## Status

`tapin` is at v0.1 (`0.1.0-dev`): single user, self-hosted, not yet published to any registry.
The kept HTTP routes and their JSON shapes follow the wire contract in
[docs/api.md](docs/api.md), so clients written against earlier tapin versions keep working; see
also [docs/gate.md](docs/gate.md).

## License

Apache-2.0 — see [LICENSE](LICENSE).
