# Contributing

## Dev setup

```sh
git clone https://github.com/OrHershko/tapin tapin && cd tapin
npm ci
npm run check     # lint + format:check + typecheck + test — must be green at every commit
```

Requires Node.js >= 22. Work on your own branch in your own worktree; never commit to `main`,
never push. Commits use Conventional Commits (`feat:`, `fix:`, `test:`, `docs:`, `chore: ...`),
small and imperative.

## Standards (PLAN §3)

- Plain ESM `.mjs` + JSDoc types; `tsc --noEmit` with `checkJs` strict in CI. No TypeScript
  rewrite, no `any`, no `@ts-ignore`.
- Prettier (printWidth 100, double quotes, semicolons, LF) and ESLint flat config with **zero
  warnings**: file ≤ 400 lines, function ≤ 60 lines, `complexity` ≤ 12.
- One responsibility per module; each module starts with a header comment stating its purpose
  and the invariants it protects. Every exported function has `@param`/`@returns`; shared
  shapes are `@typedef`s in the module that owns them.
- No `process.exit` or `console.*` in library modules (`src/cli/*` is the only exception):
  inject a logger (`src/logger.mjs`, redacts anything named token/cookie/authorization/
  password/secret/key) and throw typed errors (`src/errors.mjs`: `TapinError` with `code`).
- No silent catch: every `catch` rethrows, returns a documented result, or logs at debug with a
  reason. Secrets are compared with `crypto.timingSafeEqual`, never logged, and key buffers are
  zero-filled when practical.
- Time and randomness are injected (`now`/`rng`) where tests need them — never `Date.now()`
  hard-coded in pure logic.
- Cross-platform: `path.join` / `os.homedir` / `os.tmpdir`. The vault dir defaults per
  platform (see [docs/configuration.md](docs/configuration.md)).
- Tests: `node:test` + `node:assert/strict`, one `test/<area>/<module>.test.mjs` per module,
  deterministic, no real network and no real browser (`FakeEngine`), temp dirs under
  `os.tmpdir()`. **A security-relevant behavior change needs a test that fails on the old
  behavior first.** Target ≥ 85% line coverage on `src/vault`, `src/gate` (excluding engines),
  `src/sites`, `src/config` (`npm run coverage`).
- No new runtime dependency without a written justification (default answer: no). Runtime deps
  are only `playwright-core` and `camoufox-js`.
- No personal data in the repository: no names, emails, hostnames, absolute personal paths or
  personal site entries. Neutral examples only (`example.com`). English only (Hebrew lives only
  in `src/ui/page/locales/he.json`).
- Generated docs: the config table in [docs/configuration.md](docs/configuration.md) and the
  route table in [docs/gate.md](docs/gate.md) are generated (`node scripts/gen-config-docs.mjs`,
  `node scripts/gen-route-table.mjs`); the tests in `test/docs/` and `test/gate/docs.test.mjs`
  fail when the committed files are out of date.
- Docs tests also enforce the link checker (`test/docs/links.test.mjs`) and the forbidden-words
  rule (`test/docs/forbidden-words.test.mjs`): markdown must not contain evasion/marketing
  vocabulary, personal names or email addresses — the test file lists the exact words, and only
  the two allow-listed README sentences (the NOT list, the passkey note) are exempt.

## Clean-clone rule

Your work is only done if it passes in a fresh clone of your branch:

```sh
git clone <your-worktree> /tmp/x && cd /tmp/x && npm ci && npm run check
```

`.gitignore` hides `*.vault`/`*.enc`/`*.token`; test fixtures with those names need an explicit
`!path` negation, and `git status --ignored` must show no ignored file your tests read (verify
with `git ls-files`).

## Adding a site

Copy `sites/example.json` to `sites/<id>.json`, fill in the fields, and test with
`TAPIN_SITES_DIR=$PWD/sites tapin sites` and `tapin start --site <id>`. The full field and
regex rules, with a worked example, are in [docs/sites.md](docs/sites.md). Core code never
names a site — a new site is a data file only.

## Adding an engine

The gate never names a browser: it builds a `GuardPolicy` and calls the engine's
`launch({ profileDir | storageState, fingerprint, guard }) -> Session`. To add an engine:

1. Create `src/gate/engine/<name>.mjs`, taking the injected modules through `EngineDeps` — do
   not import a browser at module top level.
2. Return `{ name, launch(options) }`; `launch` installs the guard before the first navigation,
   closes popups, blocks service workers, implements every `Session` method
   (`goto`, `back`, `screenshot`, `text`, `click`, `type`, `press`, `scroll`, `currentUrl`,
   `storageState`, `cookies`, `onRequest`, `close`) and makes `close()` idempotent.
3. Return the fingerprint object actually used as `session.fingerprint` (or `null`).
4. Add the name to `listEngines()` and the factory map in `src/gate/engine/index.mjs`, plus
   adapter tests with fake browser modules and a case in `test/e2e/engine.e2e.mjs` if the
   browser supports it.
5. Update [docs/engines.md](docs/engines.md).

Never hard-wire an engine into gate logic, and never add a flag that disables the sandbox or
the guard.

## Questions

Open an issue on the code host. For security matters, see [SECURITY.md](SECURITY.md) — report
privately, never in a public issue.
