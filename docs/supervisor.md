# Supervisor (`tapin start`)

The supervisor (`src/run/supervisor.mjs`, entry `src/cli/start.mjs`) is the foreground process
behind `tapin start --site <id>[,<id>]`. It owns the whole stack lifecycle: it mints the secrets,
spawns the gate and UI children, optionally runs the `tailscale serve` mapping, writes the
pair-link file, `stack.json` and `agent.token`, prints `READY pair_link_file=<path>`, and stops
**everything** when anything goes wrong. Nothing is ever restarted.

Binding behavior: PLAN §5.7 (process model and boot protocol) and §4/I7 (stop-all semantics).
This document describes the v0.1 implementation and adds one protocol event to §5.7 (see
"Pair-window watch" below — flagged for the controller to fold back into PLAN §5.7).

## Process tree

```
tapin start (supervisor, foreground, owns the terminal)
├── gate child   node src/gate/main.mjs   stdio: pipe,pipe,pipe   boot: role=gate   (secrets via stdin)
├── ui child     node src/ui/main.mjs      stdio: pipe,pipe,pipe   boot: role=ui     (secrets via stdin)
└── tailscale serve --https=<servePort> http://127.0.0.1:<ui.port>   (foreground child, only when remote.mode="tailscale-serve")
```

- Children are spawned with `child_process.spawn(process.execPath, [<main.mjs>], { stdio: ["pipe","pipe","pipe"] })`.
- Before anything is spawned, `tapin start` takes the release-style `<home>/run/stack.lock`
  (0600, pid content published atomically by temp file + hard link, fd kept open) so two
  concurrent starts cannot share one home and vault. A second start that finds the lock checks
  whether the recorded pid is a live tapin supervisor: live → usage error naming the pid, stale
  → remove and retry once. The lock is removed together with the other run files on every stop
  path.
- A recorded stack is live when its pid is a tapin supervisor: the pid is alive, its platform
  start time matches the recorded `pidStart` (when recorded), and its command line is the
  supervisor entry point (`src/run/supervisor.mjs`, or `src/cli/index.mjs` with `start`). The
  gate must then answer `GET /<token>/status` within 2 s to be **verified**. A dead pid or a
  failed process-identity check is deterministic evidence that the stack is gone: the record
  is removed (`tapin close` prints `nothing to close`, exit 0). A live, identity-verified
  stack whose status probe fails is **not** stale (F1): its files are kept, `readStackFile`
  returns it with `verified: false`, `tapin status` warns, `tapin start` refuses with "try
  again", and `tapin close` falls back to stopping the supervisor pid. The token is never sent
  before the process identity check.
- **Secrets never travel in argv or env.** The supervisor writes ONE line of JSON (the boot
  message) plus `\n` to each child's stdin and keeps the pipe open. stdin EOF means the
  supervisor died, and the child shuts down by itself and exits.
- Boot messages (validated by the children; unknown keys rejected; tokens/keys 24–64 hex):
  - gate: `{ "role":"gate", "config":<Config>, "secrets":{ "agentToken","phoneToken" }, "sites":[...], "startSite", "vaultDir", "outDir" }`
  - ui: `{ "role":"ui", "config":<Config>, "secrets":{ "phoneToken","pairKey" }, "gatePort", "vaultDir", "uiHosts":[...], "siteLabels":{...} }`
- Child stdout: JSON lines only — `{"event":"ready","port":n}` once listening on 127.0.0.1,
  `{"event":"paired","count":n}` (UI only, see below), `{"event":"stopped","reason":...}`
  before exit. stderr: logger JSON lines. Exit codes: 0 clean, 2 invalid boot message,
  1 runtime failure. One stdout line is capped at 1 MiB: a child that writes more without a
  newline fails with `STACK_BOOT_FAILED` (the buffered bytes are dropped, never accumulated).
- `uiHosts` (PLAN §5.7): for `remote.mode="tailscale-serve"` the tailscale DNS name with and
  without the serve port (`<dns>:<servePort>`, plus bare `<dns>` when the port is 443); for
  `mode="none"` the loopback hosts `127.0.0.1:<ui.port>` and `localhost:<ui.port>`; always
  plus the configured `ui.hosts`.

## Sequence

```mermaid
sequenceDiagram
    autonumber
    participant S as supervisor (tapin start)
    participant G as gate child
    participant U as ui child
    participant T as tailscale serve
    S->>S: loadConfig (flags>env>file), validate sites, take run/stack.lock, refuse LIVE stack (UsageError)
    S->>S: mint agentToken/phoneToken/pairKey (crypto.randomBytes)
    S->>G: spawn, write boot line to stdin (one JSON line, kept open)
    G-->>S: {"event":"ready","port":gatePort}   (timeout 20 s, else precise redacted error)
    S->>U: spawn, write boot line (uiHosts incl. tailscale dns if enabled)
    U-->>S: {"event":"ready","port":uiPort}
    opt remote.mode = "tailscale-serve"
        S->>T: serve --https=<servePort> http://127.0.0.1:<uiPort> (foreground child)
        S->>S: probe https://<dns>:<servePort>/ (any HTTP status answers; 6 s timeout)
    end
    S->>S: write run/pair_link.txt (0600) = <baseUrl>/?k=<pairKey>[#<ui.pairFragment>]
    S->>S: write run/stack.json (0600) + run/agent.token (0600)
    S-->>S: stdout: READY pair_link_file=<path>   (path only — the link is never printed/logged)
    Note over S,U: pair-window watch: U emits {"event":"paired","count":n}; if count stays 0 for ui.pairWindowMin, S stops everything
    S-->>S: runs until: any child exit | SIGINT/SIGTERM/SIGHUP (SIGBREAK win32) | pair-window expiry
    S->>G: POST http://127.0.0.1:<gatePort>/<agentToken>/close (2.5 s timeout)
    S->>S: wait (<= 10 s overall) for the gate child to finish its bounded vault save and exit
    S->>S: then end the remaining children's stdin; wait; kill what is left
    opt tailscale-serve
        S->>T: kill serve child; tailscale serve --https=<servePort> off
    end
    S->>S: rm run/pair_link.txt, run/stack.json, run/agent.token, run/stack.lock
    S-->>S: exit with the stack's exit code
```

Spawn order is exactly: **gate → ui → (tailscale serve) → probe → pair-link file → stack.json

- agent.token → `READY`**. The pair link is written to `<home>/run/pair_link.txt` with mode
  0600 (atomic temp+rename, stale files from a hard-killed run are replaced). `baseUrl` is
  `https://<dns-name>:<servePort>` for tailscale-serve, else `http://127.0.0.1:<ui.port>`.

## Exit codes

| code | meaning                                                                                                                                                               |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | clean stop: signal (SIGINT/SIGTERM/SIGHUP, SIGBREAK on win32) or pair-window expiry with nobody paired                                                                |
| 1    | a child failed (exit before/after ready, spawn error), readiness timeout, or the tailscale serve probe failed — everything is stopped and cleaned first               |
| 2    | usage/config error: bad flag or config file (`ConfigError` message + path), unknown site id, or a LIVE stack already exists in `<home>/run/stack.json` (`UsageError`) |

`tapin start` prints `READY pair_link_file=<path>` exactly once on stdout (path only). A bad
config or flag exits 2 with the `ConfigError` message; every command (`status close wait mcp
start sites config`) loads the real `loadConfig` (flags > env `TAPIN_*` > file > defaults) and
honours `--home` / `home` from the config file.

## Files written (all under `<home>/run`, dir mode 0700)

| file                | mode         | content                                                                                                                                                                                                        | removed at shutdown |
| ------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `run/pair_link.txt` | 0600, atomic | `<baseUrl>/?k=<pairKey>[#<ui.pairFragment>]` + `\n` — **the only place the pair key exists**; never printed or logged, only its path appears on the READY line                                                 | yes                 |
| `run/stack.json`    | 0600, atomic | `{pid, pidStart, agentPort, agentTokenFile, startedAt}` — never the token itself (enforced by `src/run/stack-file.mjs`); `pidStart` is the platform process start-time fingerprint used to detect a reused pid | yes                 |
| `run/agent.token`   | 0600, atomic | the agent token + `\n` (read fresh by clients on every request)                                                                                                                                                | yes                 |
| `run/stack.lock`    | 0600, held   | `{pid, pidStart}` of the supervisor holding the start lock; removed on every stop path                                                                                                                         | yes                 |

Stale files of a hard-killed previous run are replaced on start. A recorded stack is **live**
when its pid is alive, its recorded `pidStart` matches, and its command line is the supervisor
entry point. A live pid that fails those deterministic checks (dead pid, recycled pid, wrong
start time, unrelated command line) is removed with `nothing to close`; a dead pid also counts
as no stack and the next start replaces the record. A live, identity-verified stack that does
not answer the 2 s status probe is **unverified but not stale**: the record is kept with
`verified:false`, `tapin status` warns and tries, `tapin start` refuses with "try again", and
`tapin close` falls back to SIGTERM/SIGKILL on the supervisor pid. Stale run files are deleted
only when they resolve inside `<home>/run`.

## Failure modes and what the supervisor does

| failure                                                | detection                                                                                        | supervisor action                                                                                                                              |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| live stack already running                             | `stack.lock` holder + pid identity + authenticated status probe before anything is spawned       | `UsageError` naming the pid, exit 2, nothing started                                                                                           |
| dead-pid stack record                                  | `readStackFile` pid check                                                                        | counts as no stack; the next start replaces it                                                                                                 |
| live-but-unverified record / stale lock                | pid is not a tapin supervisor, start time differs or lock pid is dead                            | identity failure: one warning, delete the record inside `run/`, continue; status-probe failure only: keep it and refuse start with "try again" |
| `tapin close` cannot reach the gate                    | close POST fails/timeouts, record is identity-verified and alive                                 | SIGTERM the supervisor pid, SIGKILL after 3 s, confirm the record is gone; exit 1 if it is not                                                 |
| bad config file / env / flag                           | `loadConfig` in every command                                                                    | `ConfigError` message + path, exit 2                                                                                                           |
| unknown site id                                        | registry `get(id)`                                                                               | `UsageError` listing known ids, exit 2                                                                                                         |
| tailscale not running / MagicDNS off / HTTPS certs off | `tailscale status --json` (`Self`, `BackendState`, `Self.Online`, `Self.DNSName`, `CertDomains`) | `ConfigError` with a precise reason, exit 2, nothing spawned                                                                                   |
| child never ready                                      | no `{"event":"ready"}` within 20 s (injectable)                                                  | stop-all; error names the child and carries its **redacted** stderr tail; exit 1                                                               |
| child exits 2 (invalid boot)                           | exit event before ready                                                                          | stop-all; error includes `exited code=2` + stderr tail; exit 1                                                                                 |
| gate or ui dies at runtime                             | exit event after ready                                                                           | stop-all (never restart), exit 1                                                                                                               |
| tailscale serve probe fails                            | `probeServe` (any HTTP status = answers)                                                         | stop-all incl. `serve off`, exit 1                                                                                                             |
| tailscale serve child exits                            | exit event                                                                                       | stop-all, exit 1                                                                                                                               |
| SIGINT/SIGTERM/SIGHUP (SIGBREAK on win32)              | signal handlers registered for the run                                                           | stop-all, exit 0; concurrent triggers coalesce into one stop                                                                                   |
| nobody pairs within `ui.pairWindowMin`                 | pair-window watch (below)                                                                        | stop-all, exit 0 (I7)                                                                                                                          |
| supervisor dies hard                                   | children see stdin EOF                                                                           | children shut down cleanly by themselves (gate saves vault, UI closes server)                                                                  |

Stop-all is idempotent and coalesces concurrent triggers: POST close to the gate with the agent
token (2.5 s timeout) so the vault is saved before the browser closes; wait for the **gate
child** to exit within the overall 10 s ceiling (the gate's own vault save is bounded at 8 s);
only then end the remaining children's stdin, wait again within the ceiling, and kill what is
left. The supervisor never ends stdin before the gate finished its save — stdin EOF makes the
gate force-exit after 2 s, which used to cut the save short (F4). It then runs `tailscale serve
--https=<servePort> off` (also on every exit path, so the port can never forward to something
else later), and removes `pair_link.txt`, `stack.json`, `agent.token` and `stack.lock`. After
every exit path the run dir is empty.

## Pair-window watch (addition to PLAN §5.7 — for the controller to fold back)

I7 requires "a stack nobody paired with stops itself after the pair window", which legacy never
implemented. v0.1 defines it as a **UI-child stdout event**: the UI child emits
`{"event":"paired","count":n}` (cumulative pairing count) whenever a pairing happens. The
supervisor marks the stack paired when `count > 0`; if the count is still 0 when
`now - startedAt >= ui.pairWindowMin * 60000`, it stops everything (exit 0, reason
"pair window expired with no pairing"). This event is an addition to the §5.7 child stdout
protocol. The real UI child (`src/ui/main.mjs`) emits it after every successful pairing through
an injected `onPaired(count)` dependency (library code never prints); the supervisor side is
tested both with fake children (`test/fixtures/children/ui-fake.mjs`, `--pair-after=MS`) and with
the real `src/ui/main.mjs` against a stub gate
(`test/run/supervisor-failures.test.mjs`, "the REAL ui child emits paired ...").

## Tests

- `test/run/tokens.test.mjs`, `links.test.mjs`, `tailscale.test.mjs` — unit tests (fake
  `tailscale` executable in `test/fixtures/tailscale-fake[.cmd]`, never the real one).
- `test/run/supervisor.test.mjs`, `supervisor-failures.test.mjs` — full lifecycle with fake
  children (`test/fixtures/children/{gate,ui}-fake.mjs`): happy path (mode none and
  tailscale-serve), gate/ui death, ready timeout, invalid boot, stderr-tail redaction,
  probe failure, dns failure, double signal coalescing, pair-window expiry, pairing keeps the
  stack alive, one real-`src/ui/main.mjs` stack (stub gate) whose pairing keeps a 1.5 s window
  alive, stale files replaced, live-stack refusal, READY exactly once, secrets never in
  argv/env/logs, boot = one stdin line, run dir empty after every exit path.
- `test/cli/start.test.mjs`, `sites-config.test.mjs`, `config-wiring.test.mjs` — CLI wiring:
  `start`/`sites`/`config` plus every pre-existing command now load the real `loadConfig`
  (failing-first tests: 11 of 12 failed before the fix).
