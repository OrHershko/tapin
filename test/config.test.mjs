import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ConfigError } from "../src/errors.mjs";
import {
  configSchemaSummary,
  defaultHome,
  loadConfig,
  parseFlags,
  securityWarnings,
} from "../src/config.mjs";

/** @param {string} name @returns {string} */
const fixture = (name) => fileURLToPath(new URL(`./fixtures/config/${name}`, import.meta.url));
const PKG_SITES = fileURLToPath(new URL("../sites", import.meta.url));
const cases =
  /** @type {{ value: [string, string, unknown, string, unknown][], error: [string, string, unknown, string][], precedence: [string, { f?: Record<string, unknown>, e?: NodeJS.ProcessEnv, a?: string[] }, string, unknown][], home: [string, { env?: NodeJS.ProcessEnv, platform?: string, homedir?: string }, string][] }} */ (
    JSON.parse(fs.readFileSync(new URL("./fixtures/config/cases.json", import.meta.url), "utf8"))
  );
/** @returns {never} */
const noFile = () => {
  throw /** @type {NodeJS.ErrnoException} */ (
    Object.assign(new Error("missing"), { code: "ENOENT" })
  );
};
/** @param {unknown} obj @returns {(file: string) => string} */
const jsonFile = (obj) => () => JSON.stringify(obj);
/** @param {import("../src/config.mjs").LoadConfigOptions} [overrides] @returns {import("../src/config.mjs").LoadConfigOptions} */
const base = (overrides = {}) => ({
  argv: [],
  env: {},
  platform: "linux",
  homedir: "/home/tester",
  cwd: "/work",
  readFile: noFile,
  ...overrides,
});
/** @param {import("../src/config.mjs").LoadConfigOptions} [o] @returns {import("../src/config.mjs").Config} */
const L = (o) => loadConfig(base(o));
/** @param {() => unknown} fn @param {string} match */
const throwsConfig = (fn, match) =>
  assert.throws(fn, (err) => err instanceof ConfigError && err.message.includes(match));
/** @param {import("../src/config.mjs").Config} c @param {string} key @returns {unknown} */
const at = (c, key) =>
  key
    .split(".")
    .reduce((o, k) => /** @type {Record<string, unknown>} */ (o)[k], /** @type {unknown} */ (c));
/** @param {string} title @param {[string, () => void][]} cases */
const table = (title, cases) => {
  for (const [name, run] of cases) test(`${title} ${name}`, run);
};
/** @param {unknown} got @param {unknown} expected */
const same = (got, expected) => {
  if (Array.isArray(expected)) assert.deepEqual(got, expected);
  else assert.equal(got, expected);
};
/** @param {string | undefined} platform @returns {typeof path.posix} */
const pathOf = (platform) => (platform === "win32" ? path.win32 : path.posix);
/** @param {string} s @param {unknown} p @returns {import("../src/config.mjs").LoadConfigOptions} */
const src = (s, p) =>
  s === "f"
    ? { readFile: jsonFile(p) }
    : s === "e"
      ? { env: /** @type {NodeJS.ProcessEnv} */ (p) }
      : { argv: /** @type {string[]} */ (p) };

table(
  "value",
  cases.value.map(([s, n, p, k, x]) => [`${s}:${n}`, () => same(at(L(src(s, p)), k), x)]),
);
table(
  "error",
  cases.error.map(([s, n, p, m]) => [`${s}:${n}`, () => throwsConfig(() => L(src(s, p)), m)]),
);
table(
  "precedence",
  cases.precedence.map(([n, l, k, x]) => [
    n,
    () => same(at(L({ readFile: jsonFile(l.f ?? {}), env: l.e ?? {}, argv: l.a ?? [] }), k), x),
  ]),
);
table(
  "defaultHome",
  cases.home.map(([n, o, e]) => [
    n,
    () => assert.equal(defaultHome(o), e === "ABS:rel" ? pathOf(o.platform).resolve("rel") : e),
  ]),
);

test("defaults match PLAN 5.1 exactly", () => {
  assert.deepEqual(L(), {
    home: "/home/tester/.local/state/tapin",
    engine: "camoufox",
    locale: "en",
    sitesDir: PKG_SITES,
    doneRedirect: null,
    ui: { port: 9341, hosts: [], pairWindowMin: 15, maxPairings: 1, pairFragment: null },
    gate: { port: 9340 },
    remote: { mode: "none", servePort: 8445 },
    unlockMin: 30,
    idleMin: 15,
    ttlMin: 30,
    agent: { input: true, unsafeCredentialAccess: false },
  });
});

test("result is deep-frozen", () => {
  const c = L({ env: { TAPIN_UI_HOSTS: "a.com" }, argv: ["--engine", "chromium"] });
  for (const v of [c, c.ui, c.ui.hosts, c.gate, c.remote, c.agent]) assert.ok(Object.isFrozen(v));
  assert.throws(() => (c.engine = "camoufox"), TypeError);
  assert.throws(() => (c.ui.port = 1), TypeError);
  assert.throws(() => c.ui.hosts.push("x.com"), TypeError);
});

test("inputs (argv, env) are never mutated", () => {
  const argv = ["--engine", "chromium", "--ui-port", "1234"];
  const env = { TAPIN_LOCALE: "he", TAPIN_UI_HOSTS: "a.com" };
  const argvSnap = [...argv];
  const envSnap = { ...env };
  L({ argv, env, readFile: jsonFile({ agent: { input: false }, ui: { hosts: ["f.com"] } }) });
  assert.deepEqual(argv, argvSnap);
  assert.deepEqual(env, envSnap);
});

test("layers merge deeply instead of replacing", () => {
  const c = L({
    readFile: jsonFile({ ui: { port: 1111, hosts: ["f.com"] } }),
    env: { TAPIN_UI_MAX_PAIRINGS: "5" },
  });
  assert.equal(c.ui.port, 1111);
  assert.deepEqual(c.ui.hosts, ["f.com"]);
  assert.equal(c.ui.maxPairings, 5);
});

test("parseFlags parses every flag", () => {
  const argv = [
    "--config",
    "c.json",
    "--engine",
    "chromium",
    "--site",
    "ab,cd",
    "--locale",
    "en-US",
    "--home",
    "/h",
    "--ui-port",
    "1024",
    "--gate-port",
    "443",
    "--remote",
    "tailscale-serve",
    "--unsafe-credential-access",
    "--pair-fragment",
    "my-app_1.0~done",
  ];
  assert.deepEqual(parseFlags(argv), {
    config: "c.json",
    engine: "chromium",
    site: ["ab", "cd"],
    locale: "en-US",
    home: "/h",
    uiPort: 1024,
    gatePort: 443,
    remote: "tailscale-serve",
    unsafeCredentialAccess: true,
    pairFragment: "my-app_1.0~done",
  });
});

test("ui.pairFragment: default, file, env, flag, precedence, validation", () => {
  assert.equal(L().ui.pairFragment, null);
  assert.equal(
    L({ readFile: jsonFile({ ui: { pairFragment: "app.done" } }) }).ui.pairFragment,
    "app.done",
  );
  assert.equal(L({ readFile: jsonFile({ ui: { pairFragment: null } }) }).ui.pairFragment, null);
  assert.equal(L({ env: { TAPIN_UI_PAIR_FRAGMENT: "env_frag-1" } }).ui.pairFragment, "env_frag-1");
  assert.equal(L({ argv: ["--pair-fragment", "flag.frag"] }).ui.pairFragment, "flag.frag");
  assert.equal(
    L({
      readFile: jsonFile({ ui: { pairFragment: "file" } }),
      env: { TAPIN_UI_PAIR_FRAGMENT: "env" },
      argv: ["--pair-fragment", "flag"],
    }).ui.pairFragment,
    "flag",
  );
  const frag = L({ argv: ["--pair-fragment", "aZ09._~-".repeat(8)] }).ui.pairFragment;
  assert.ok(typeof frag === "string");
  assert.equal(frag.length, 64);
  throwsConfig(() => L({ readFile: jsonFile({ ui: { pairFragment: "a b" } }) }), "ui.pairFragment");
  throwsConfig(
    () => L({ readFile: jsonFile({ ui: { pairFragment: "x".repeat(65) } }) }),
    "ui.pairFragment",
  );
  throwsConfig(() => L({ readFile: jsonFile({ ui: { pairFragment: 5 } }) }), "ui.pairFragment");
  throwsConfig(() => L({ env: { TAPIN_UI_PAIR_FRAGMENT: "a/b" } }), "ui.pairFragment");
  throwsConfig(() => L({ argv: ["--pair-fragment", ""] }), "--pair-fragment");
});

test("parseFlags empty argv and --flag=value form; --site not in Config", () => {
  assert.deepEqual(parseFlags([]), {});
  assert.deepEqual(parseFlags(["--engine=chromium"]), { engine: "chromium" });
  assert.deepEqual(parseFlags(["--site", "ab,cd"]).site, ["ab", "cd"]);
  assert.equal("site" in L({ argv: ["--site", "ab,cd"] }), false);
});

test("loadConfig uses injected platform and homedir", () => {
  assert.equal(L({ env: { LOCALAPPDATA: "C:\\la" }, platform: "win32" }).home, "C:\\la\\tapin");
  assert.equal(L({ env: { XDG_STATE_HOME: "/xdg" }, platform: "darwin" }).home, "/xdg/tapin");
});

test("default <home>/config.json is read from disk when present; missing falls back", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapin-w2d-"));
  // The default home layout is platform-specific: use the env var the host platform reads.
  const env = process.platform === "win32" ? { LOCALAPPDATA: dir } : { XDG_STATE_HOME: dir };
  const options = { argv: [], env, platform: process.platform, homedir: dir, cwd: dir };
  const empty = loadConfig(options);
  assert.equal(empty.engine, "camoufox");
  const home = path.join(dir, "tapin");
  assert.equal(empty.home, home);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.json"), '{"engine":"chromium","ui":{"port":4321}}');
  const c = loadConfig(options);
  assert.equal(c.engine, "chromium");
  assert.equal(c.ui.port, 4321);
  assert.equal(c.home, home);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("relative home/sitesDir in a file resolve against the file dir, never cwd", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapin-w2d-"));
  const file = path.join(dir, "conf.json");
  fs.writeFileSync(file, '{"home":"vault","sitesDir":"sites"}');
  const c = loadConfig({
    argv: ["--config", file],
    env: {},
    platform: process.platform,
    homedir: "/h",
    cwd: "/elsewhere",
  });
  assert.equal(c.home, path.join(dir, "vault"));
  assert.equal(c.sitesDir, path.join(dir, "sites"));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("--config relative path resolves against cwd", () => {
  let seen = "";
  const c = L({
    argv: ["--config", "rel.json"],
    cwd: "/work",
    readFile: (f) => {
      seen = f;
      return '{"engine":"chromium"}';
    },
  });
  assert.equal(seen, path.posix.join("/work", "rel.json"));
  assert.equal(c.engine, "chromium");
});

test("file errors: missing explicit file, invalid JSON, wrong root type, read error", () => {
  throwsConfig(
    () =>
      L({
        argv: ["--config", fixture("nope.json")],
        platform: process.platform,
      }),
    "not found",
  );
  throwsConfig(() => L({ argv: ["--config", "x"], readFile: () => "{ oops" }), "not valid JSON");
  throwsConfig(
    () =>
      L({
        argv: ["--config", fixture("array.json")],
        platform: process.platform,
        readFile: undefined,
      }),
    "not a JSON object",
  );
  throwsConfig(
    () =>
      L({
        argv: ["--config", fixture("string.json")],
        platform: process.platform,
        readFile: undefined,
      }),
    "not a JSON object",
  );
  throwsConfig(
    () =>
      L({
        argv: ["--config", "x"],
        readFile: () => {
          throw new Error("EACCES");
        },
      }),
    "cannot read config file",
  );
  throwsConfig(() => L({ env: { TAPIN_CONFIG: "/nope.json" } }), "not found");
});

test("TAPIN_CONFIG selects the config file", () => {
  const c = L({
    env: { TAPIN_CONFIG: fixture("valid.json") },
    platform: process.platform,
    readFile: undefined,
  });
  assert.equal(c.engine, "chromium");
});

test("full valid fixture applies every key (file-relative paths vs file dir)", () => {
  const c = L({
    argv: ["--config", fixture("valid.json")],
    platform: process.platform,
    cwd: "/work",
    readFile: undefined,
  });
  const dir = path.dirname(fixture("valid.json"));
  assert.equal(c.locale, "he-IL");
  assert.equal(c.doneRedirect, "https://example.com/done");
  assert.deepEqual(c.ui, {
    port: 1111,
    hosts: ["a.com", "b.co"],
    pairWindowMin: 10,
    maxPairings: 2,
    pairFragment: "my-app_1.0~done",
  });
  assert.deepEqual(c.gate, { port: 2222 });
  assert.deepEqual(c.remote, { mode: "tailscale-serve", servePort: 443 });
  assert.equal(c.unlockMin, 60);
  assert.equal(c.idleMin, 5);
  assert.equal(c.ttlMin, 90);
  assert.deepEqual(c.agent, { input: false, unsafeCredentialAccess: true });
  assert.equal(c.home, path.join(dir, "rel-home"));
  assert.equal(c.sitesDir, path.join(dir, "rel-sites"));
});

table("securityWarnings", [
  ["none by default", () => assert.deepEqual(securityWarnings(L()), [])],
  [
    "unsafeCredentialAccess warns loudly",
    () => {
      const w = securityWarnings(L({ argv: ["--unsafe-credential-access"] }));
      assert.equal(w.length, 1);
      assert.match(w[0], /SECURITY WARNING/);
      assert.match(w[0], /unsafeCredentialAccess/);
    },
  ],
  [
    "tailscale-serve warns",
    () => {
      const w = securityWarnings(L({ argv: ["--remote", "tailscale-serve"] }));
      assert.equal(w.length, 1);
      assert.match(w[0], /tailscale-serve/);
    },
  ],
  [
    "both warn",
    () =>
      assert.equal(
        securityWarnings(L({ argv: ["--remote", "tailscale-serve", "--unsafe-credential-access"] }))
          .length,
        2,
      ),
  ],
]);

test("configSchemaSummary lists keys, defaults, env names and flags", () => {
  const s = configSchemaSummary();
  const needles = [
    "ui.port",
    "TAPIN_UI_PORT",
    "9341",
    "camoufox",
    "doneRedirect",
    "TAPIN_AGENT_UNSAFE_CREDENTIAL_ACCESS",
    "agent.unsafeCredentialAccess",
    "remote.servePort",
    "8445",
    "--unsafe-credential-access",
    "TAPIN_UI_PAIR_WINDOW_MIN",
  ];
  for (const needle of needles) assert.ok(s.includes(needle), `summary missing ${needle}`);
});
