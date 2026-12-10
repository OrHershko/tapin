import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";

import { BootError, validateBootMessage } from "../../src/gate/boot.mjs";
import { ConfigError } from "../../src/errors.mjs";
import { SITES_DIR, TOKENS, makeConfig, removeDir, tempDir } from "./support.mjs";

/** @type {string[]} */
const created = [];
after(() => {
  for (const dir of created) removeDir(dir);
});

/**
 * @param {object} [overrides]
 * @returns {Record<string, unknown>}
 */
function boot(overrides = {}) {
  const home = tempDir();
  created.push(home);
  return {
    role: "gate",
    config: makeConfig({ home }),
    secrets: { ...TOKENS },
    sites: ["alpha", "beta"],
    startSite: "alpha",
    vaultDir: path.join(home, "vault"),
    outDir: path.join(home, "out"),
    ...overrides,
  };
}

/** @param {Record<string, unknown>} value @param {string} part */
function reject(value, part) {
  assert.throws(
    () => validateBootMessage(value),
    (error) => error instanceof BootError && error.message.includes(part),
    part,
  );
}

test("valid boot message is normalized; gate.port 0 is accepted for ephemeral tests", () => {
  const value = boot();
  const valid = validateBootMessage(value);
  assert.equal(valid.role, "gate");
  assert.deepEqual(valid.sites, ["alpha", "beta"]);
  assert.equal(valid.startSite, "alpha");
  assert.equal(valid.secrets.agentToken, TOKENS.agentToken);
  assert.equal(valid.config.sitesDir, SITES_DIR);
  removeDir(/** @type {string} */ (value.config && valid.config.home));
});

test("unknown keys are rejected at boot, secrets and config levels", () => {
  reject({ ...boot(), extra: 1 }, 'unknown key "extra"');
  reject({ ...boot(), secrets: { ...TOKENS, extra: "x" } }, 'unknown key "extra"');
  const value = boot();
  const config = /** @type {Record<string, unknown>} */ (value.config);
  reject({ ...value, config: { ...config, extra: 1 } }, 'unknown key "extra"');
  reject(
    {
      ...value,
      config: {
        ...config,
        ui: { .../** @type {Record<string, unknown>} */ (config.ui), extra: 1 },
      },
    },
    'unknown key "extra"',
  );
});

test("role, token shape and distinct tokens are enforced", () => {
  reject({ ...boot(), role: "ui" }, "role");
  reject({ ...boot(), secrets: { ...TOKENS, agentToken: "short" } }, "secrets.agentToken");
  reject({ ...boot(), secrets: { ...TOKENS, phoneToken: "zz".repeat(24) } }, "secrets.phoneToken");
  const same = { agentToken: TOKENS.agentToken, phoneToken: TOKENS.agentToken };
  reject({ ...boot(), secrets: same }, "must differ");
});

test("sites: non-empty, unique, well-formed; startSite must be listed", () => {
  const value = boot();
  reject({ ...value, sites: [] }, "sites");
  reject({ ...value, sites: ["alpha", "alpha"] }, "duplicate");
  reject({ ...value, sites: ["Bad"] }, "sites");
  reject({ ...value, sites: null }, "sites");
  reject({ ...value, startSite: "gamma" }, "startSite");
  reject({ ...value, startSite: 42 }, "startSite");
});

test("vaultDir and outDir must be absolute paths", () => {
  reject({ ...boot(), vaultDir: "relative/vault" }, "vaultDir");
  reject({ ...boot(), outDir: "" }, "outDir");
});

test("config shape: engine, locale, ports, minutes and agent booleans", () => {
  const value = boot();
  const config = /** @type {Record<string, unknown>} */ (value.config);
  reject({ ...value, config: { ...config, engine: "webkit" } }, "config.engine");
  reject({ ...value, config: { ...config, locale: "english" } }, "config.locale");
  reject({ ...value, config: { ...config, gate: { port: 70000 } } }, "config.gate.port");
  reject({ ...value, config: { ...config, gate: { port: "9340" } } }, "config.gate.port");
  reject({ ...value, config: { ...config, unlockMin: 0 } }, "config.unlockMin");
  reject(
    {
      ...value,
      config: { ...config, agent: { input: true, unsafeCredentialAccess: "yes" } },
    },
    "config.agent.unsafeCredentialAccess",
  );
  reject({ ...value, config: { ...config, doneRedirect: 7 } }, "config.doneRedirect");
  reject({ ...value, config: null }, "config");
});

test("BootError is a ConfigError so the process entry can exit with code 2", () => {
  assert.ok(new BootError("x") instanceof ConfigError);
  assert.equal(new BootError("x").code, "BOOT_ERROR");
});

test("the validator never mutates the input", () => {
  const value = boot();
  const copy = JSON.parse(JSON.stringify(value));
  validateBootMessage(value);
  assert.deepEqual(value, copy);
  const home = /** @type {string} */ (/** @type {Record<string, unknown>} */ (value.config).home);
  assert.ok(fs.existsSync(home));
  removeDir(home);
});
