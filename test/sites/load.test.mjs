import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ConfigError } from "../../src/errors.mjs";
import { loadSitesDir } from "../../src/sites/registry.mjs";

const fixtures = fileURLToPath(new URL("../fixtures/sites/", import.meta.url));
const sitesDir = fileURLToPath(new URL("../../sites/", import.meta.url));

/** A dir holding one unparseable .json file (created in tmpdir: prettier must not see it). */
function badJsonDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapin-sites-"));
  fs.writeFileSync(path.join(dir, "broken.json"), "{ this is not json");
  return dir;
}

test("loadSitesDir reads *.json non-recursively, sorted, ignoring other files", () => {
  const reg = loadSitesDir(fixtures + "ok");
  assert.deepEqual(
    reg.list().map((s) => s.id),
    ["alpha", "beta"],
  );
  assert.equal(reg.loginUrl("alpha"), "https://alpha.example.com/login");
  assert.ok(Object.isFrozen(reg));
});

test("loadSitesDir ignores subdirectories (non-recursive)", () => {
  const reg = loadSitesDir(fixtures + "nested");
  assert.deepEqual(
    reg.list().map((s) => s.id),
    ["top"],
  );
});

test("loadSitesDir on a dir with no json files yields an empty registry", () => {
  const reg = loadSitesDir(fixtures + "empty");
  assert.deepEqual(reg.list(), []);
  assert.deepEqual(reg.parseSiteIds(undefined), []);
});

test("duplicate ids across files -> ConfigError naming the file and the first file", () => {
  assert.throws(
    () => loadSitesDir(fixtures + "dup"),
    (e) =>
      e instanceof ConfigError &&
      e.message.includes("b.json") &&
      e.message.includes('duplicate site id "same"') &&
      e.message.includes("a.json"),
  );
});

test("invalid JSON -> ConfigError naming the file and the JSON error", () => {
  const dir = badJsonDir();
  try {
    assert.throws(
      () => loadSitesDir(dir),
      (e) =>
        e instanceof ConfigError &&
        e.message.includes("broken.json") &&
        e.message.includes("invalid JSON"),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid site -> ConfigError naming the file and the reason", () => {
  assert.throws(
    () => loadSitesDir(fixtures + "badsite"),
    (e) =>
      e instanceof ConfigError &&
      e.message.includes("bad.json") &&
      e.message.includes("must be anchored"),
  );
});

test("never partially loads: a valid file sorting first does not rescue a bad one", () => {
  // mixed/ contains a-good.json (valid) and z-bad.json (forbidden host regex)
  assert.throws(
    () => loadSitesDir(fixtures + "mixed"),
    (e) =>
      e instanceof ConfigError &&
      e.message.includes("z-bad.json") &&
      e.message.includes('must not match "127.0.0.1"'),
  );
});

test("unreadable dir and bad arguments -> ConfigError", () => {
  assert.throws(
    () => loadSitesDir(fixtures + "does-not-exist"),
    (e) => e instanceof ConfigError && e.message.includes("ENOENT"),
  );
  assert.throws(() => loadSitesDir(""), ConfigError);
  // @ts-expect-error intentional non-string dir
  assert.throws(() => loadSitesDir(123), ConfigError);
});

test("the shipped sites/ dir loads and both files pass the validator", () => {
  const reg = loadSitesDir(sitesDir);
  assert.deepEqual(
    reg.list().map((s) => [s.id, s.loginUrl]),
    [
      ["example", "https://example.com/login"],
      ["github", "https://github.com/login"],
    ],
  );
  const gh = reg.get("github");
  assert.deepEqual(gh.ssoHosts, []);
  assert.equal(gh.family.length, 3);
  assert.ok(gh.family[0].test("github.com") && gh.family[0].test("api.github.com"));
  assert.ok(gh.family[1].test("assets.githubassets.com"));
  assert.ok(gh.family[2].test("raw.githubusercontent.com"));
  assert.ok(!gh.hosts[0].test("evilgithub.com"));
});
