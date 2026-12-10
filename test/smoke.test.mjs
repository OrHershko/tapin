import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("package metadata is publish-gate ready except for the private flag", () => {
  assert.equal(pkg.name, "tapin");
  assert.equal(pkg.version, "0.1.0-dev");
  assert.equal(pkg.private, true);
  assert.equal(pkg.license, "Apache-2.0");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.engines.node, ">=22");
  assert.equal(pkg.bin.tapin, "src/cli/index.mjs");
  assert.equal(pkg.exports["."], "./src/index.mjs");
});
