# tapin documentation

- [README.md](../README.md) — what tapin is, how it works, install, quick start, security model.
- [quickstart.md](quickstart.md) — install, start, pair, unlock, Done, stop; commands and exit codes.
- [architecture.md](architecture.md) — processes, engine interface, vault, guard, roles, state machine.
- [configuration.md](configuration.md) — every config key, type, default, env var and flag; home/vault dirs.
- [remote-access.md](remote-access.md) — localhost-only default, Tailscale Serve and Cloudflare Tunnel recipes, pair-link rules, `ui.pairFragment`.
- [sites.md](sites.md) — writing and testing `sites/<id>.json` site files.
- [supervisor.md](supervisor.md) — `tapin start`: process tree, boot protocol, lifecycle, exit codes, shutdown.
- [gate.md](gate.md) — the gate: boot protocol, state machine, generated route table, guard wiring, credential scope.
- [ui-server.md](ui-server.md) — the phone UI server: routes, Host/Origin checks, pairing, vault gate, passkeys.
- [ui-page.md](ui-page.md) — the phone page: structure, CSP, i18n, tests.
- [engines.md](engines.md) — engine interface, Camoufox/Chromium adapters, navigation guard, adding an engine.
- [mcp.md](mcp.md) — MCP server registration, tools, the NEEDS_HUMAN flow, CLI client commands.
- [api.md](api.md) — HTTP API wire contract: routes, roles, request/response shapes.
- [threat-model.md](threat-model.md) — assets, actors, trust boundaries, mitigations, residual risks.
- [SECURITY.md](../SECURITY.md) — how to report a vulnerability, scope, supported versions.
- [CONTRIBUTING.md](../CONTRIBUTING.md) — dev setup, standards, adding a site or an engine.
