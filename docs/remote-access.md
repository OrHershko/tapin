# Remote access (using a phone)

By default everything is localhost-only: the gate binds `127.0.0.1:<gate.port>` (9340) and the
UI server binds `127.0.0.1:<ui.port>` (9341) — `src/gate/index.mjs` and `src/ui/index.mjs`
(`server.listen(port, "127.0.0.1")`). Nothing in tapin opens a socket on any other interface, and
tapin contains **no tunnel code of its own**. The UI server is the only process meant to be
reachable from a phone, and only through a mapping you run yourself. Two recipes:

| recipe                        | config                                   | link base URL                              |
| ----------------------------- | ---------------------------------------- | ------------------------------------------ |
| Tailscale Serve (primary)     | `remote.mode: "tailscale-serve"`         | `https://<your-dns-name>:<servePort>`      |
| Cloudflare Tunnel (secondary) | `remote.mode: "none"` + `ui.hosts` entry | `https://<public-hostname>` (you build it) |

## Tailscale Serve (primary)

Set in `tapin.config.json` (or `TAPIN_REMOTE_MODE=tailscale-serve`, or `--remote tailscale-serve`):

```json
{ "remote": { "mode": "tailscale-serve", "servePort": 8445 } }
```

What the supervisor does (`src/run/supervisor.mjs`, `src/run/tailscale.mjs`,
[supervisor.md](supervisor.md)):

1. Runs `tailscale status --json` and requires the daemon to be running and online, MagicDNS on
   (`Self.DNSName`) and HTTPS certificates on (`CertDomains` covering the DNS name). Otherwise
   it exits 2 with a precise `ConfigError` and starts nothing.
2. Spawns `tailscale serve --https=<servePort> http://127.0.0.1:<ui.port>` as a **foreground
   child** (never `--bg`), then probes `https://<dns-name>:<servePort>/` (any HTTP status
   answers; 6 s timeout). A failed probe stops the whole stack.
3. Adds `<dns-name>:<servePort>` (plus the bare `<dns-name>` when the port is 443) to the UI's
   `Host` allow-list, together with the loopback hosts and your `ui.hosts`.
4. Writes the pair link as `https://<dns-name>:<servePort>/?k=<pairKey>` into
   `<home>/run/pair_link.txt` and prints only `READY pair_link_file=<path>`.

What it undoes at shutdown (any exit path: signal, child exit, `tapin close`, pair-window
expiry): POSTs `close` to the gate so the vault is saved, kills the children, kills the
`tailscale serve` child **and** runs `tailscale serve --https=<servePort> off` so the port can
never forward to something else later, then removes `pair_link.txt`, `stack.json` and
`agent.token`. The mapping lives exactly as long as the stack.

Startup logs `SECURITY WARNING: tailscale-serve exposes stack beyond localhost`
(`securityWarnings()` in `src/config.mjs`).

Owner steps: `tailscale up`, enable MagicDNS and HTTPS certificates in the Tailscale admin
console, start the stack with `remote.mode: "tailscale-serve"`, then open the link from
`pair_link.txt` on the phone (it is already the `https://<dns-name>:<servePort>/?k=...` form).
Tailscale ACLs still apply: anyone who can reach the serve port can attempt pairing, which is
why the pairing key is one-use and short-lived.

## Cloudflare Tunnel (secondary)

tapin has no Cloudflare code; you run the tunnel yourself and point it at the UI port:

```sh
cloudflared tunnel --url http://127.0.0.1:9341
```

Then add the public hostname to the UI's `Host` allow-list, otherwise every request is refused
with 421 (DNS-rebinding guard):

```json
{ "ui": { "hosts": ["tapin.example.com"] } }
```

(`ui.hosts` entries are bare hostnames, no scheme or port; `TAPIN_UI_HOSTS=tapin.example.com`
works too.) Start the stack with the default `remote.mode: "none"`. The pair link file then
contains `http://127.0.0.1:9341/?k=<pairKey>` — replace the origin with your public HTTPS
hostname when you open it on the phone: `https://tapin.example.com/?k=<pairKey>`. The `Secure`
session cookie and the `Origin == https://<Host>` POST check both work through the tunnel's
HTTPS. The gate port (9340) must stay unreachable from the tunnel.

## What NOT to do

- **Never expose the gate port (9340).** The gate has no `Host` allow-list; its only
  authentication is the agent token in the URL path, and tokens in URLs leak through logs,
  history and referrers. The UI server is the only process with defense in depth (Host
  allow-list, Origin checks, cookie). Keep 9340 loopback-only.
- **Never reuse a pair link.** It is one-use by default (`ui.maxPairings: 1`) within
  `ui.pairWindowMin` (15 min) of stack start, first pairing wins, and a successful unlock or
  Done closes pairing permanently. A used or expired link answers 403.
- **Never put the pair link in a chat or anywhere others can read it.** Until it is used or
  expired it is a bearer credential for the phone role: whoever opens it first gets the session
  cookie and can see the streamed screen and type into the browser. The link is written only
  to `<home>/run/pair_link.txt` (0600) and deleted at shutdown; only its path is ever printed.

## `ui.pairFragment`

An optional opaque string, `^[A-Za-z0-9._~-]{1,64}$`, set via `ui.pairFragment` /
`TAPIN_UI_PAIR_FRAGMENT` / `--pair-fragment`. The supervisor appends it to the pairing link as
a URL fragment: `...?k=<pairKey>#<pairFragment>` (`buildPairLink` in `src/run/links.mjs`). A
fragment is never sent to the server in an HTTP request, so it cannot affect authentication —
it is there so an app that receives the link (for example a mobile app that opens pair links in
an in-app browser) can read `location.hash` and use it to recognize and handle the link, e.g.
route it to the in-app browser instead of the system browser. With no app, leave it `null`.
