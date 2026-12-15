<div align="center">

<br />

# tapin

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/mark-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="assets/mark-light.svg" />
  <img src="assets/mark-dark.svg" width="76" height="76" alt="tapin" />
</picture>

**A human gate for authenticated agent browser sessions.**

**[Quick start](docs/quickstart.md)** &nbsp;·&nbsp; **[Architecture](docs/architecture.md)** &nbsp;·&nbsp; **[Security](docs/threat-model.md)** &nbsp;·&nbsp; **[MCP](docs/mcp.md)**

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="assets/hero-light.svg" />
  <img src="assets/hero-dark.svg" width="900" alt="One hand-off in three steps. The agent calls tapin_navigate and gets NEEDS_HUMAN: unlock the vault on your phone and press Done. The owner does that step on the phone page and presses Done. tapin_status then answers state unlocked, agent open, loggedIn true, host github.com" />
</picture>

</div>

<br />

> Agents are good at the ten steps after a login and useless at the login itself. Ask one to fetch
> a page behind 2FA and it either fails honestly or, worse, tries to look like a person. Handing
> the model a password is the wrong answer to that problem.
>
> **tapin makes the human a tool call.** The agent drives the browser. When it reaches a step that
> only you can do, the call returns `NEEDS_HUMAN: ...` instead of failing, you do that one step on
> your phone, press **Done**, and the agent continues in the same session.

<br />

## The flow

<img align="right" width="260" src="assets/demo.gif" alt="Recording of a real run on an iPhone: the unlock screen, Face ID, the streamed X login page, the email and the emailed code typed on the phone, the signed-in timeline, then the Saved screen saying the agent continues on its own" />

1. An agent drives the browser through the gate, over MCP tools or the local HTTP API.
2. On a login, 2FA or CAPTCHA wall, its tools return `NEEDS_HUMAN: ...` and stop.
3. You open a one-use pairing link on your phone and unlock the encrypted vault.
4. You do that one step in the streamed page, then press **Done**.
5. The session is saved encrypted and the agent continues on its own for up to 30 minutes.

**You log in once.** The first run is a real login, 2FA included, as in the recording. After
that the session lives encrypted in the vault, so every later run is one Face ID (or a code and
your passphrase) and **Done**: no password and no 2FA until the site itself ends the session.

**What it is for:** the agent tasks that stop at "please sign in" today.

- reading a statement, an invoice or a dashboard that sits behind 2FA
- working in your own X or GitHub account without handing over the password
- any page behind a CAPTCHA or an emailed code, which you solve yourself

<sub>The recording is a real run on an iPhone, cut and sped up. Face ID unlocks the vault, the
owner signs in to X in the streamed page with the code X sent by email, presses <b>Done</b>, and
the page says the agent continues on its own. The address bar, the email address and the
timeline are blurred.</sub>

<br clear="right" />

## Why not just...

| instead of tapin                           | what goes wrong                                                                 |
| :----------------------------------------- | :------------------------------------------------------------------------------ |
| pasting the password into the prompt       | the model, its logs and its provider now hold it, and 2FA still stops the agent |
| pointing the agent at your browser profile | the agent can use every account you are signed in to, any time, unwatched       |
| a hosted browser with a live view          | a third party runs the browser and holds your signed-in session                 |
| letting the agent ask for the code in chat | one-time codes end up in a chat log, and the agent still needs your password    |

With tapin the credentials stay with you: you type them on your phone, the agent is locked while
you do, and what it gets afterwards is a signed-in browser for at most 30 minutes, which it
cannot steer off the sites you chose. It never receives the cookies themselves (unless you start
with `--unsafe-credential-access`, see [Security model](#security-model)).

<div align="center">
<br />
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/arch-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="assets/arch-light.svg" />
  <img src="assets/arch-dark.svg" width="900" alt="tapin architecture: on your machine, tapin start runs a supervisor with two children. The agent reaches the gate on 127.0.0.1:9340, which owns the browser engine and its guard and opens and saves the vault. The phone reaches the UI server on 127.0.0.1:9341 through a one-use pair link; the UI server runs the unlock against the vault and proxies only the phone routes to the gate" />
</picture>
<br /><br />
</div>

## Quick start

Requires Node.js 22 or newer. From a clone of this repository:

```sh
git clone https://github.com/OrHershko/tapin tapin
cd tapin
npm ci
npm link        # optional: puts `tapin` on your PATH
```

Then start a stack against one of the bundled sites:

```sh
tapin start --site github
```

It prints exactly one line and runs in the foreground until stopped:

```text
READY pair_link_file=/home/you/.local/state/tapin/run/pair_link.txt
```

The pairing link itself is only inside that file (mode 0600). It is never printed, never logged,
one use only, and it expires after 15 minutes. Open it on the phone, enroll TOTP plus a
passphrase on first run (add a passkey afterwards for Face ID), unlock, do the step, press
**Done**.

The phone has to reach this machine over HTTPS. With Tailscale on both devices,
`tapin start --site github --remote tailscale-serve` sets that up and tears it down with the
stack; [remote access](docs/remote-access.md) also covers Cloudflare Tunnel.

Two sites ship with the repository, `github` and `example`. Any other site is one JSON file: the
hosts it runs on, the hosts that share its cookies, and its SSO hosts. Write it as described in
[sites](docs/sites.md), keep it in a folder of your own and point `TAPIN_SITES_DIR` at it.

```sh
tapin status                              # status JSON of the running stack, no secrets
tapin wait --event done --timeout 600     # block until you press Done
tapin sites                               # the site registry: id, label, login host
tapin config                              # effective config with security warnings
tapin close                               # stop gate and UI, clean the run dir
```

Real output while the stack sits locked, before anyone pairs:

```json
{
  "state": "locked",
  "agent": "locked",
  "host": "",
  "loggedIn": false,
  "taps": 0,
  "vault": false,
  "sites": []
}
```

Exit codes are part of the contract: `0` ok, `1` failure, `2` usage or config, `3` timeout on
`wait`, `4` no running stack. Every key, flag and environment variable is in
[configuration](docs/configuration.md).

## The phone page

Three screens, one page. Nothing to install on the phone: it is a normal browser tab with six
toolbar buttons, the streamed page, a text field, **Done**, **Manual login** and **Lock now**.

<div align="center">
<img src="assets/phone-locked.png" width="250" alt="Unlock screen: choose the sites, then Unlock with passkey, or Use code and passphrase" />
&nbsp;
<img src="assets/phone-unlocked.png" width="250" alt="Streamed session: the GitHub page with the toolbar, the status line, the text field, Send, Done, Manual login and Lock now" />
&nbsp;
<img src="assets/phone-saved.png" width="250" alt="After Done: Saved, the agent continues on its own until the window ends, with Back to browser and Lock now" />
<br />
<sub>Unlock, the streamed session, and the screen after <b>Done</b>. Captured from the real page at 480 px.</sub>
</div>

<br />

Until you press **Done**, every agent route except `status` and `close` answers
`403 {"error":"locked"}`. **Manual login** re-locks the agent while you work. **Lock now** ends
the window immediately. Unlock is a hard 30-minute stop, and the stack shuts itself down when
nobody pairs within 15 minutes or nothing happens for 15 minutes.

## What the agent gets

Register the MCP server and the model sees plain tools, not a browser API:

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

| tool                        | what it returns                                                 |
| :-------------------------- | :-------------------------------------------------------------- |
| `tapin_status`              | state, current host and title, whether the agent may act        |
| `tapin_snapshot`            | a JPEG of the page, for the model to look at                    |
| `tapin_text`                | the current URL with the query stripped, plus page text         |
| `tapin_navigate`            | goes to a URL the site policy allows, or `400 host not allowed` |
| `tapin_click`, `tapin_type` | input into the page; on by default, off with `agent.input`      |
| `tapin_wait_for_human`      | blocks until you press **Done**                                 |
| `tapin_close`               | stops the whole stack                                           |

When the gate is locked, the tools answer `NEEDS_HUMAN: ...` as text. A well-behaved agent
stops and asks you instead of inventing a workaround. Full wire contract:
[api.md](docs/api.md), tool list: [mcp.md](docs/mcp.md).

## Security model

- **Two roles, two tokens.** The agent token reaches only the gate on `127.0.0.1:9340`; the
  phone token reaches the UI server, which proxies a fixed phone route list. The gate compares
  both tokens in constant time, in one pass, before any route work. See
  [threat model](docs/threat-model.md#7-roles-and-agent-locking).
- **Locked means locked.** Until **Done**, every agent route except `status` and `close` is
  `403`. See [the gate](docs/gate.md).
- **The pairing link is a key, not a link.** One use by default, valid 15 minutes, 0600 on disk,
  never logged. The UI checks the `Host` header against an allow list, POSTs require the exact
  `Origin` plus JSON, and the session cookie is `HttpOnly; Secure; SameSite=Strict`.
- **The vault is encrypted at rest.** AES-256-GCM under a scrypt-derived key, unlock with TOTP
  plus passphrase or a passkey (the 32-byte key wrapped under the authenticator's PRF output).
  Three wrong attempts start a persistent lockout. See
  [vault crypto and lockout](docs/threat-model.md#9-vault-crypto-and-lockout).

Passkey unlock is tested with 1Password and Apple Passwords passkeys on iOS; TOTP + passphrase always works.

- **The browser cannot wander.** The navigation guard allows public HTTPS hosts only (no
  loopback, no LAN, no IP literals, no tunnel hosts), and the main frame only to the selected
  sites plus their SSO hosts. Popups are closed, service workers blocked. See
  [navigation guard](docs/engines.md#navigation-guard).
- **No telemetry, no account, no relay.** The only network calls are to the sites you open, plus
  the one-time Camoufox download on first launch. Logs never contain tokens, cookies,
  passphrases or the pairing key. See
  [capture and log hygiene](docs/threat-model.md#11-capture-and-log-hygiene).

`tapin start --unsafe-credential-access` unlocks the cookie, storage, request-log and replay
routes for a single site. It is off by default because it hands the agent the session itself,
which is the thing the human gate exists to avoid. Every run prints the warning when it is on.

## Under the hood

|                      |                                                       |
| :------------------- | ----------------------------------------------------: |
| Source               |                     88 modules, 17.5k lines in `src/` |
| Tests                | 97 files, 21.1k lines, 749 passing with `node --test` |
| Documents            |                       14 pages, 3.2k lines in `docs/` |
| Runtime dependencies |        `playwright-core`, plus optional `camoufox-js` |
| Processes            |            supervisor, gate on `:9340`, UI on `:9341` |

Three processes, one command. `tapin start` validates the config, takes `run/stack.lock`, mints
the tokens, spawns the gate and then the UI with their secrets in a one-line JSON boot message on
stdin, optionally starts `tailscale serve`, and stops everything when either child exits. The
browser is addressed through an engine interface (`camoufox`, `chromium`, `fake`), so gate code
never names a browser. The navigation guard is installed before the first request, as a PAC for
Camoufox and as a Playwright route plus CDP for Chromium.

Read [architecture](docs/architecture.md) for the process map, [supervisor](docs/supervisor.md)
for the lifecycle, and [ui-server](docs/ui-server.md) and [ui-page](docs/ui-page.md) for the phone
side.

<details>
<summary><b>Build, test, and the docs suite</b></summary>

<br />

```sh
npm ci
npm run check     # eslint, prettier --check, tsc --noEmit, node --test
npm test          # the 749 tests alone
node scripts/gen-route-table.mjs    # regenerate the route table in docs/gate.md
node scripts/gen-config-docs.mjs    # regenerate the config table in docs/configuration.md
node scripts/gen-readme-svg.mjs     # regenerate the README diagrams in assets/
```

The docs are tested, not just written: route headings must match `src/gate/routes.mjs`, config
keys must match the schema, and every relative link and `#anchor` must resolve under GitHub's
slug rules. `test/docs/forbidden-words.test.mjs` also fails the build on marketing words this
project refuses to use.

</details>

<br />

## What it is not

It is not a scraper, a stealth tool, a CAPTCHA solver, a proxy rotator, a multi-tenant service, and it does not bypass detection.

- The default engine keeps a stable device identity per profile, so repeated visits look like the
  same machine. It does not try to look like a person who is not there.
- Not multi-user. One owner, one vault, one stack per home directory, bound to loopback.
- Not a way around a wall for someone who is not you. If a site forbids automation, tapin does not
  change that; it only lets the human do the human part.
- Not finished. v0.1 (0.1.0-dev), self-hosted, unpublished. The kept HTTP routes follow the wire
  contract in [api.md](docs/api.md); everything else may still move.

## Requirements

- Node.js 22 or newer.
- Linux, macOS and Windows: CI runs `npm ci` and `npm run check` on ubuntu-latest,
  windows-latest and macos-latest with Node 22 and 24. Other platforms are untested.
- An engine: Camoufox (default, optional dependency) or Playwright Chromium with
  `--engine chromium`. Plain `npm ci` installs both; `npm ci --omit=optional` still works with
  Chromium.
- A phone with a browser, and an HTTPS route from it to this machine: Tailscale Serve or a
  tunnel, see [remote access](docs/remote-access.md). The stack itself binds to loopback only.
- An authenticator app for the TOTP code you enroll on the first run. A passkey can replace it
  for daily unlocks once enrolled.

## Support

If tapin saved you from pasting a password into a prompt, or if your agent now stops where it
should instead of guessing, a star is the cheapest way to say so. Bug reports with
`tapin status` output are worth more than stars.

## License

Apache-2.0, see [LICENSE](LICENSE).
