# Quick start

Get a stack running, pair a phone, unlock, press Done, and stop again. Everything below was
run against this repository (Node 24, Linux); see the task report for the exact outputs.

## 1. Install

```sh
git clone https://github.com/OrHershko/tapin tapin && cd tapin
npm ci
npm link        # optional, puts `tapin` on your PATH
```

Requires Node.js >= 22. Without `npm link` use `node src/cli/index.mjs <command>`.

## 2. Start a stack

```sh
tapin start --site example
```

prints exactly one line and then runs in the foreground until stopped:

```
READY pair_link_file=<home>/run/pair_link.txt
```

The pairing link itself is only in that file (mode 0600) — it is never printed or logged. With
the default `remote.mode: "none"` the UI is reachable at `http://127.0.0.1:9341` on this machine
only; to pair an actual phone use Tailscale Serve, see [remote-access.md](remote-access.md).

While the stack runs, `<home>/run/` contains `pair_link.txt`, `stack.json` and `agent.token`
(all 0600); after shutdown the run dir is empty.

## 3. Pair and unlock on the phone

Open the link from `pair_link.txt` in a browser (or on your phone via Tailscale). On the first
run the page shows enrollment: add the TOTP secret to your authenticator and choose a
passphrase (20–256 chars, no whitespace, at least three of lower/upper/digit/symbol). On
every later run, unlock with a passkey or with TOTP code + passphrase. Then do the one step the
agent could not do (login, 2FA, CAPTCHA) in the streamed browser and press **Done**.

Until Done, every agent route except `status` and `close` answers `403 {"error":"locked"}`;
MCP tools return a `NEEDS_HUMAN: ...` text instead of an error (see [mcp.md](mcp.md)).

## 4. Drive it

```sh
tapin status                 # status JSON of the running stack (no secrets)
tapin wait --event done --timeout 600   # block until the owner presses Done
tapin sites                  # list the site registry (id, label, login URL)
tapin config                 # effective config, secrets-free, with security warnings
```

From the agent side, register the MCP server ([mcp.md](mcp.md)):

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

Tools: `tapin_status`, `tapin_snapshot`, `tapin_text`, `tapin_navigate`, `tapin_click`,
`tapin_type`, `tapin_wait_for_human`, `tapin_close`.

## 5. Stop

```sh
tapin close                  # prints "closed", stops gate + UI, removes the run files
```

`Ctrl-C` on the `tapin start` process does the same. The supervisor never restarts anything: if
any child exits, a signal arrives, or nobody pairs within 15 minutes, the whole stack stops and
the run dir is cleaned.

## Commands and exit codes

```
tapin start --site <id>[,<id>] [--config f] [--home d] [--engine e] [--locale l] [--remote mode]
      [--ui-port n] [--gate-port n] [--pair-fragment s] [--unsafe-credential-access]
tapin status | close | wait --event unlocked|done [--timeout s] | sites | config [--schema] | mcp
      [--home dir] [--config file]
```

Exit codes: `0` ok, `1` failure, `2` usage/config, `3` timeout (`wait`), `4` no running stack
(`status`/`close`/`wait` find the stack via `<home>/run/stack.json`; a dead pid counts as
"no running stack", and a live pid that is not a tapin gate — recycled pid or a stranger on the
port — is removed, with `close` then exiting 0 and printing `nothing to close`). `tapin mcp`
starts without a stack, warns once, and reports `NO_STACK` per tool until one is running.

## Next

- Sites you can log into: [sites.md](sites.md) (`tapin start --site github`).
- Every config key, env var and flag: [configuration.md](configuration.md).
- Pairing a real phone: [remote-access.md](remote-access.md).
- How the pieces fit: [architecture.md](architecture.md).
