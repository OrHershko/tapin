# Security policy

## Reporting a vulnerability

Report vulnerabilities privately through the code host's private vulnerability reporting
feature — on GitHub: the repository's **Security** tab → **Advisories** → **Report a
vulnerability**. Do not open a public issue, pull request or discussion for a vulnerability.
Please include: the affected version/commit, the affected component (gate, UI server,
supervisor, vault, guard, CLI/MCP), a description of the impact, and a reproducer if you have
one. You will get a response through the same private channel.

## Supported versions

Only the latest commit on the default branch is supported. `tapin` is at v0.1 (`0.1.0-dev`);
there are no older supported releases yet, so always test against the current tree.

## Scope

**In scope (please report):**

- getting around the phone page's protections: Host allow-list, session cookie,
  Origin/Content-Type checks, pairing rules (one-use key, window, first-pairing-wins, pairing
  closed after unlock/Done);
- a leak of the agent token, phone token, pairing key, passphrase, TOTP secret, PRF output or
  vault key (in responses, logs, files, URLs or error messages);
- a weakness in the vault crypto (AES-256-GCM, scrypt key derivation, AAD tags, salts,
  atomic writes, lockout) or in the passkey wrap;
- an escape of the browser guard (navigation to loopback/LAN/IP-literal/tunnel hosts,
  main-frame hosts outside the selected sites + SSO hosts, popups, service workers);
- anything that lets the agent reach a route it should not reach before Done (the locked gate),
  or a route gated behind `agent.input` / `agent.unsafeCredentialAccess` when the flag is off.

**Not a vulnerability (by design):**

- the agent reading page content, screenshots or page text **after** the owner pressed Done —
  that is the product: the owner unlocked the session for the agent;
- the owner typing credentials on the phone being visible on the phone screen;
- an attacker who is the same OS user on the same machine: they can read the vault files and
  call the loopback ports directly, and that is explicitly out of the threat model;
- a tailnet peer reaching the UI server without the pairing key: they get 403 everywhere except
  the `GET /open` presence probe, by design.

## Known limits

Copied from [docs/threat-model.md](docs/threat-model.md) and [docs/engines.md](docs/engines.md)
— no limits are invented here:

- **Same-machine / same-OS-user attacker**: out of scope — can read both tokens, the vault dir,
  `lockout.json`, roll `totp.enc`/`profile.vault` back to an older `.bak` (accepted rollback),
  read process memory, or edit the scripts and relaunch them with its own `NODE_OPTIONS`.
- **DNS rebinding window**: the guard resolves a name, decides, and the browser resolves it
  again when connecting; a hostile authoritative DNS server can answer differently to each.
  IP literals, local suffixes and host allowlists are the primary defences; DNS answers are
  not pinned.
- **WebSockets and browser-internal connections** are not covered by PAC/CDP; treat a WebSocket
  as untrusted even when its initial URL looked public.
- **Redirect hops inside cross-process iframes** may not be visible to the Chromium CDP session.
- **Plain HTTP subresources** to public hosts are allowed by design.
- **Same-origin page JavaScript**: once a selected site is loaded, its own JS can do what that
  origin is allowed to do; the guard limits destinations, not page behaviour.
- **`/open`** is an unauthenticated (Host-gated) presence probe by design: it returns only
  `{open, until}`.
- A Tailscale ACL that exposes the serve mapping to untrusted tailnet members weakens every
  other control on the phone side.

If you are unsure whether something is in scope, report it privately anyway.
