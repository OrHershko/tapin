/**
 * Guards the Windows install contract (PLAN §3 cross-platform).
 *
 * `camoufox-js` is optional because `npm ci` synthesises `node-gyp rebuild` for its
 * `better-sqlite3` dependency on Windows, and that fails without Visual Studio Build Tools.
 * npm's lockfile metadata omits the package's declared `"gypfile": false`, so the lock
 * records it explicitly; without that hint npm builds from source even though the tarball
 * ships prebuilt binaries, fails the optional subtree, and removes the default engine.
 * If this test fails after regenerating the lock, re-add `"gypfile": false` to the
 * `node_modules/better-sqlite3` entry.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

/** @typedef {{ dependencies?: Record<string, string>, optionalDependencies?: Record<string, string> }} Manifest */
/** @typedef {{ packages: Record<string, { optional?: boolean, gypfile?: boolean }> }} Lock */

/** @param {string} name @returns {unknown} */
function readJson(name) {
  return JSON.parse(fs.readFileSync(new URL(`../${name}`, import.meta.url), "utf8"));
}

test("camoufox-js stays optional and the lock keeps better-sqlite3 prebuilt-only", () => {
  const pkg = /** @type {Manifest} */ (readJson("package.json"));
  assert.equal(pkg.dependencies?.["camoufox-js"], undefined, "camoufox-js must not be required");
  assert.equal(pkg.optionalDependencies?.["camoufox-js"], "0.14.0");
  const lock = /** @type {Lock} */ (readJson("package-lock.json"));
  const entry = lock.packages["node_modules/better-sqlite3"];
  assert.ok(entry, "better-sqlite3 is in the lock");
  assert.equal(entry.optional, true, "it is only reachable through the optional engine");
  assert.equal(
    entry.gypfile,
    false,
    'the lock must repeat "gypfile": false or npm ci builds it on Windows',
  );
});
