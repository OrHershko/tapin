# tapin MCP server and CLI client commands

`tapin` exposes the running stack (the gate's agent routes, see `docs/api.md`) to AI agents
through a minimal, dependency-free [MCP](https://modelcontextprotocol.io) server over stdio,
plus a small CLI for humans. The server holds **no secrets**: it finds the running stack via
`<home>/run/stack.json` and reads the agent token file fresh on every request.

## Registering the server

The server is the `tapin mcp` subcommand; it speaks newline-delimited JSON-RPC 2.0 on
stdin/stdout and never writes anything but protocol messages to stdout (diagnostics go to
stderr as JSON log lines).

Claude Code:

```sh
claude mcp add tapin -- tapin mcp
```

Generic MCP client configuration (any client that supports stdio servers):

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

Options: `--home <dir>` selects the tapin home (default: `$TAPIN_HOME`, else the platform
state dir — `$XDG_STATE_HOME/tapin` or `~/.local/state/tapin`, `%LOCALAPPDATA%\tapin` on
Windows); `--config <file>` is honoured when `src/config.mjs` provides `loadConfig`.

Protocol support: `initialize` negotiates among `2025-06-18`, `2025-03-26` and `2024-11-05`
(replying with the newest version both sides support), then `notifications/initialized`,
`ping`, `tools/list` and `tools/call`. Unknown methods answer JSON-RPC `-32601`, malformed
JSON `-32700`, invalid params `-32602`; tool failures are normal results with
`isError: true`, never protocol errors.

## Tools

All inputs are JSON-Schema validated (`additionalProperties: false`); every tool returns MCP
content blocks: text for the JSON and text results, an `image` block for `tapin_snapshot`.

| tool                   | arguments                                                                      | result                                                          |
| ---------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| `tapin_status`         | —                                                                              | status JSON (whitelisted fields only, no secrets)               |
| `tapin_snapshot`       | —                                                                              | MCP `image` content block (base64 jpeg, `mimeType: image/jpeg`) |
| `tapin_text`           | —                                                                              | `{url, text}` of the current page                               |
| `tapin_navigate`       | `url` (<= 2048 chars)                                                          | `{ok, url}`                                                     |
| `tapin_click`          | `selector` and/or `text`, `nth?`                                               | `{ok, url}` or `{ok: 0, error}`                                 |
| `tapin_type`           | `text` (1..6000 chars, documented insert limit), `selector?`, `nth?`, `clear?` | `{ok}` or `{ok: 0, error}`                                      |
| `tapin_wait_for_human` | `event: "unlocked" \| "done"`, `timeoutSec?` (default 600)                     | `{event, elapsedMs}` or a `TIMEOUT:` text                       |
| `tapin_close`          | —                                                                              | `closed` (works while locked)                                   |

`tapin_wait_for_human` polls the `status` route once per second until `state` becomes
`"unlocked"` (event `unlocked`) or `doneCount` increases past the value seen at call start
(event `done`), and then returns `{event, elapsedMs}`. On timeout it returns a text starting
with `TIMEOUT:` and `isError: true`.

## The NEEDS_HUMAN flow

Until the owner presses **Done** on their phone, every agent route except `status` and
`close` answers `403 {"error":"locked"}` (docs/api.md §1.1, gate 2). When a tool hits that,
it does **not** fail: it returns `isError: false` with a text starting with:

```
NEEDS_HUMAN: unlock the vault on your phone and press Done, then call this tool again (state: locked)
```

So the agent should surface that text to its user, wait for the human to finish the step on
the phone, and then either retry the tool or call `tapin_wait_for_human` to block until
`unlocked`/`done`. `tapin_status`, `tapin_close` and `tapin_wait_for_human` keep working while
locked (the wire exempts `status` and `close`, and waiting polls `status`), which is what makes
`tapin wait --event unlocked` useful.

## CLI

```sh
tapin status [--home dir] [--config file]   # print status JSON (secrets absent)
tapin close  [--home dir] [--config file]   # close the running stack
tapin wait --event unlocked|done [--timeout s] [--home dir] [--config file]
tapin mcp    [--home dir] [--config file]   # run the MCP server on stdio
```

Exit codes: `0` ok, `1` failure, `2` usage, `3` timeout (`wait`), `4` no running stack.
`tapin mcp` does not resolve a stack at startup: if none is running it logs a warning and
each tool reports `NO_STACK`; it exits `0` when stdin closes, and it reads the record again
on every tool call, so it picks up a stack started later.
`status`/`close`/`wait`/`mcp` find the running stack via `<home>/run/stack.json`
(`{pid, pidStart, agentPort, agentTokenFile, startedAt}`, mode `0600`, removed at shutdown).
A recorded stack counts as running when its pid is alive, its recorded start time matches and
its command line is the tapin supervisor. A live pid that fails those deterministic checks is
a stale record: it is removed with one warning and `close` exits 0 with `nothing to close`;
files outside `<home>/run` are never deleted. A live, identity-verified stack whose
`GET /<token>/status` probe times out or fails is **not** deleted: MCP tools still try the
gate and return its typed error (`AGENT_NETWORK`/`AGENT_TIMEOUT`/`AGENT_*`), and `close` falls
back to stopping the supervisor pid. A dead pid counts as "no running stack" and its stale run
files are removed.

The MCP transport caps one stdin line at 8 MiB (`MAX_MCP_LINE_BYTES`): a longer line is
answered with one `-32600` error and is never parsed.

## Security notes

- **Agent token**: never stored in `stack.json` and never held by the MCP server — only the
  path `agentTokenFile` is stored there, and the client re-reads that file on **every**
  request. The token rides in the first path segment of each request (wire format
  `/<token>/<route>`), never in a header, log line or error message; error texts are scrubbed
  of token occurrences before being returned.
- **Loopback only**: the agent client refuses base URLs that are not loopback
  (`127.0.0.0/8`, `::1`, `localhost`) unless `allowRemote: true` is passed explicitly; the
  gate itself binds `127.0.0.1` only. The MCP server therefore only ever talks to
  `http://127.0.0.1:<agentPort>`.
- `stack.json` and the token file are written mode `0600` inside a `0700` `<home>/run`
  directory, atomically (temp file + rename).
- `tapin status` prints only the whitelisted, secret-free fields of the status response
  (`host`, `title`, `fp`, `loggedIn`, `captured`, `taps`, `state`, `doneCount`, `doneAt`,
  `agent`, `expiresAt`, `vault`, `sites`).
- The MCP server's diagnostics are single-line JSON on stderr through the redacting logger
  (`src/logger.mjs`); the human CLI commands write plain-text errors to stderr; stdout of
  `tapin mcp` carries protocol messages only.
