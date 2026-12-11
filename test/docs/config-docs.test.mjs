import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadConfig } from "../../src/config.mjs";
import {
  BEGIN_MARKER,
  END_MARKER,
  FLAG_BY_PATH,
  generateConfigTable,
  parseSchemaSummary,
  replaceConfigTable,
  writeConfigTable,
} from "../../scripts/gen-config-docs.mjs";

const DOC = new URL("../../docs/configuration.md", import.meta.url);
const EXAMPLE_BEGIN = "<!-- BEGIN CONFIG EXAMPLE -->";
const EXAMPLE_END = "<!-- END CONFIG EXAMPLE -->";

/** @returns {string} a fresh temp dir (also used as cwd/homedir for loadConfig) */
function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tapin-config-docs-"));
}

/**
 * @param {import("../../src/config.mjs").Config} config
 * @param {string} key dotted config path
 * @returns {unknown} the value at the path
 */
function deepGet(config, key) {
  /** @type {unknown} */
  let node = config;
  for (const part of key.split(".")) {
    node = /** @type {Record<string, unknown>} */ (node)[part];
  }
  return node;
}

test("the committed config table equals the table generated from configSchemaSummary()", () => {
  // Normalise EOLs so the check is the same on a CRLF checkout (git autocrlf) and LF.
  const markdown = fs.readFileSync(DOC, "utf8").replaceAll("\r\n", "\n");
  const table = generateConfigTable();
  const begin = markdown.indexOf(BEGIN_MARKER);
  const end = markdown.indexOf(END_MARKER);
  assert.notEqual(begin, -1, "BEGIN marker present");
  assert.notEqual(end, -1, "END marker present");
  const committed = markdown.slice(begin + BEGIN_MARKER.length, end).trim();
  assert.equal(committed, table);
  assert.equal(replaceConfigTable(markdown), markdown, "the document is up to date");
});

test("the generator reports no change on the committed document", (t) => {
  // Work on a normalised temp copy: a CRLF checkout (git autocrlf) must not make the
  // generator look "dirty", and a failing assertion must never leave the real doc edited.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapin-config-docs-gen-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "configuration.md");
  fs.writeFileSync(file, fs.readFileSync(DOC, "utf8").replaceAll("\r\n", "\n"));
  assert.equal(writeConfigTable(file), false);
});

test("missing markers are a hard error, not a silent append", () => {
  assert.throws(() => replaceConfigTable("# no markers here"), /markers/);
  assert.throws(() => replaceConfigTable(`${END_MARKER}\n${BEGIN_MARKER}`), /markers/);
});

test("parseSchemaSummary reads keys, types, defaults, env names and the flag list", () => {
  const { rows, flags } = parseSchemaSummary();
  assert.ok(rows.length >= 18, "all schema keys are parsed");
  const byKey = new Map(rows.map((r) => [r.key, r]));
  assert.deepEqual(
    {
      type: byKey.get("ui.port")?.type,
      def: byKey.get("ui.port")?.def,
      env: byKey.get("ui.port")?.env,
    },
    { type: "port", def: "9341", env: "TAPIN_UI_PORT" },
  );
  assert.equal(
    byKey.get("agent.unsafeCredentialAccess")?.env,
    "TAPIN_AGENT_UNSAFE_CREDENTIAL_ACCESS",
  );
  assert.ok(flags.includes("--unsafe-credential-access") && flags.includes("--config"));
  for (const key of Object.keys(FLAG_BY_PATH)) {
    assert.ok(byKey.has(key), `flag target ${key} exists in the schema`);
  }
});

test("every flag in the table sets its documented key through loadConfig", () => {
  const dir = tempDir();
  /** @type {Record<string, [string | null, unknown]>} flag -> [argv value or null for a bare flag, expected] */
  const cases = {
    "--home": [path.join(dir, "home"), path.join(dir, "home")],
    "--engine": ["chromium", "chromium"],
    "--locale": ["en-US", "en-US"],
    "--ui-port": ["9999", 9999],
    "--gate-port": ["9998", 9998],
    "--remote": ["tailscale-serve", "tailscale-serve"],
    "--unsafe-credential-access": [null, true],
    "--pair-fragment": ["abc.123", "abc.123"],
  };
  for (const [key, flag] of Object.entries(FLAG_BY_PATH)) {
    const sample = cases[flag];
    assert.ok(sample, `sample value for ${flag}`);
    const argv = sample[0] === null ? [flag] : [flag, sample[0]];
    const config = loadConfig({
      argv,
      env: {},
      platform: process.platform,
      homedir: dir,
      cwd: dir,
    });
    assert.deepEqual(deepGet(config, key), sample[1], `${flag} sets ${key}`);
  }
});

test("the minimal tapin.config.json example in the doc loads through loadConfig", () => {
  const dir = tempDir();
  // A CRLF checkout (git autocrlf) must parse exactly like the LF one.
  const markdown = fs.readFileSync(DOC, "utf8").replaceAll("\r\n", "\n");
  const begin = markdown.indexOf(EXAMPLE_BEGIN);
  const end = markdown.indexOf(EXAMPLE_END);
  assert.notEqual(begin, -1, "example BEGIN marker present");
  assert.notEqual(end, -1, "example END marker present");
  const block = /```json\n([\s\S]*?)```/.exec(markdown.slice(begin, end));
  assert.ok(block, "a json code block exists between the example markers");
  const example = JSON.parse(/** @type {string} */ (block[1]));
  const file = path.join(dir, "tapin.config.json");
  fs.writeFileSync(file, `${JSON.stringify(example, null, 2)}\n`);
  const config = loadConfig({
    argv: ["--config", file],
    env: {},
    platform: process.platform,
    homedir: dir,
    cwd: dir,
  });
  /** @param {unknown} node @param {string} prefix @returns {string[]} dotted leaf paths */
  const leafPaths = (node, prefix) =>
    typeof node === "object" && node !== null && !Array.isArray(node)
      ? Object.entries(/** @type {Record<string, unknown>} */ (node)).flatMap(([k, v]) =>
          leafPaths(v, prefix === "" ? k : `${prefix}.${k}`),
        )
      : [prefix];
  const leaves = leafPaths(example, "");
  assert.ok(leaves.length > 0, "the example has at least one leaf value");
  for (const leaf of leaves) {
    assert.deepEqual(
      deepGet(config, leaf),
      deepGet(
        /** @type {import("../../src/config.mjs").Config} */ (/** @type {unknown} */ (example)),
        leaf,
      ),
      `example leaf "${leaf}" survives loadConfig`,
    );
  }
});
