# Sites (`sites/<id>.json`)

A site is a data file, never a code change: core code contains no site names. `tapin start
--site <id>` selects one or more sites (`--site a,b`); the gate then allows the browser's
main frame only to those sites' hosts plus their SSO hosts, and only their session cookies
are saved into the vault.

Files live in `sitesDir` (default `<package>/sites`, override with `sitesDir` /
`TAPIN_SITES_DIR` / a config file). The loader (`src/sites/registry.mjs`, `loadSitesDir`) reads
every `*.json` in the dir non-recursively, sorted by file name, and validates each one
(`src/sites/schema.mjs`, `validateSite`) before anything loads: one invalid file aborts the
whole load with a `ConfigError` naming the file and the reason, and a duplicate `id` is
rejected.

## Fields

| key         | type           | required | rule                                                                                                           |
| ----------- | -------------- | -------- | -------------------------------------------------------------------------------------------------------------- |
| `id`        | string         | yes      | `^[a-z][a-z0-9-]{1,31}$`                                                                                       |
| `label`     | string         | yes      | 1..64 chars, shown on the phone page                                                                           |
| `loginUrl`  | string         | yes      | `https:` URL, ≤ 2048 chars, no userinfo, public multi-label hostname, port only with `allowPort: true`         |
| `hosts`     | regex string[] | yes      | non-empty; the site's own navigable (main-frame) hostnames                                                     |
| `family`    | regex string[] | yes      | non-empty; every hostname whose cookies/localStorage belong to the site, and it must match the `loginUrl` host |
| `ssoHosts`  | regex string[] | yes      | identity-provider hosts allowed as top-level navigation during login (empty = none)                            |
| `notes`     | string         | no       | ≤ 500 chars, free text (`null` allowed)                                                                        |
| `allowPort` | boolean        | no       | default `false`; `true` allows a non-443 port in `loginUrl`                                                    |

Unknown keys are rejected. `loginUrl` hostnames must be public: no IP literals in any spelling
(dotted, decimal, hex, octal), no IPv6 brackets, no `localhost`/`*.localhost`.

## What `hosts` vs `family` vs `ssoHosts` mean

- **`hosts`** — the site's own hostnames the browser may navigate to as the main frame (the
  legacy `ACTIVE_HOSTS`). Subdomains are included by the usual anchored pattern.
- **`family`** — every hostname attributed to the site for session storage (the legacy
  `SITE_FAMILY`): a cookie domain matches after stripping one leading dot and lowercasing, and
  the first matching site wins (`siteOfCookieDomain`); an origin counts only when it is
  `https:` (`siteOfOrigin`). Asset/CDN hosts that share the session belong here, not in
  `hosts`. Google/IdP cookies are never persisted — only the site's own family.
- **`ssoHosts`** — IdP hosts that may be opened as top-level navigation while logging in
  (the legacy `SSO_HOSTS`). Empty array means none.

## Regex rules

Every entry in `hosts`/`family`/`ssoHosts` is compiled once, frozen, and must be:

- anchored (`^...$`), 1..200 chars, a plain regex string with no flags;
- unable to match loopback, metadata, RFC1918, CGNAT, link-local, unspecified or broadcast
  addresses, including IPv6 loopback/ULA/link-local/IPv4-mapped forms, in both the raw host
  and `https://<host>/` origin spelling (for example `localhost`, `10.20.30.40`,
  `192.168.5.5`, `169.254.169.254`, `255.255.255.255`, `[::1]`, `[fe80::1]`,
  `[::ffff:127.0.0.1]`, `0x7f000001`, `2130706433`);
- free of catastrophic backtracking (nested quantifiers like `(a+)+`, `(.*)*` are rejected; the
  standard subdomain shape `^(?:[a-z0-9-]+\.)*example\.com$` is fine);
- rejected: lookahead/lookbehind, backreferences, patterns that time out on adversarial 253-char hostnames.

The usual subdomain pattern for a site at `example.com` is
`^(?:[a-z0-9-]+\.)*example\.com$` — it matches `example.com` and any depth of subdomains, and
nothing else (`evil-example.com` and `example.com.evil.io` do not match).

## Worked example (fictional `acme` site)

The app lives at `app.acme.example.com` (only that host is navigable as the main frame), all of
`*.acme.example.com` (including the asset host `cdn.acme.example.com`) shares the session
cookies, and the IdP lives at `idp.example.com`:

<!-- BEGIN SITE EXAMPLE -->

```json
{
  "id": "acme",
  "label": "Acme",
  "loginUrl": "https://app.acme.example.com/login",
  "hosts": ["^app\\.acme\\.example\\.com$"],
  "family": ["^(?:[a-z0-9-]+\\.)*acme\\.example\\.com$"],
  "ssoHosts": ["^(?:[a-z0-9-]+\\.)*idp\\.example\\.com$"],
  "notes": "Fictional worked example for docs."
}
```

<!-- END SITE EXAMPLE -->

## Testing a site file

List a directory of site files through the real loader and validator:

```sh
TAPIN_SITES_DIR=$PWD/mysites tapin sites
```

prints `id\tlabel\tlogin_host\tlogin_url` per site, or exits 2 with the `ConfigError` naming
the bad file and rule. `tapin start --site acme` validates the selected ids against the
registry (an unknown id exits 2 and lists the known ids). `test/docs/sites-doc.test.mjs` feeds
the worked example above to `validateSite`/`createRegistry`, so the example in this document
is always valid.

To ship a site: copy `sites/example.json` to `sites/<id>.json`, fill in the fields, run
`tapin sites`, then `tapin start --site <id>`.
