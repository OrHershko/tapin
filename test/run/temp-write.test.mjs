/**
 * R2-14: predictable `<file>.<pid>.tmp` names must not be followed if a symlink is planted.
 * The destination symlink behaviour (rename replaces it) must stay as it was.
 */

import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { writeAgentToken } from "../../src/run/children.mjs";
import { writePairLinkFile } from "../../src/run/links.mjs";
import { writeStackFile } from "../../src/run/stack-file.mjs";

const skipSymlinks =
  process.platform === "win32" ? "symlinks need extra Windows privileges" : false;

/** @returns {Promise<string>} */
async function tmpDir() {
  return mkdtemp(path.join(os.tmpdir(), "tapin-temp-"));
}

/**
 * @param {string} file
 * @returns {string}
 */
function tempOf(file) {
  return `${file}.${process.pid}.tmp`;
}

/**
 * @param {string} dir
 * @returns {Promise<{ dir: string, victim: string, target: string }>}
 */
async function planted(dir) {
  const victim = path.join(dir, "victim.txt");
  const target = path.join(dir, "run");
  await mkdir(target, { recursive: true });
  await writeFile(victim, "ORIGINAL");
  return { dir, victim, target };
}

test(
  "writeAgentToken refuses a symlink at its temp path and leaves the target untouched",
  { skip: skipSymlinks },
  async () => {
    const { victim, target } = await planted(await tmpDir());
    const file = path.join(target, "agent.token");
    await symlink(victim, tempOf(file));
    await assert.rejects(
      writeAgentToken(file, "ab".repeat(24)),
      (err) => err instanceof Error && "code" in err && err.code === "RUN_TEMP_UNSAFE",
    );
    assert.equal(await readFile(victim, "utf8"), "ORIGINAL");
  },
);

test(
  "writePairLinkFile refuses a symlink at its temp path and leaves the target untouched",
  { skip: skipSymlinks },
  async () => {
    const { victim, target } = await planted(await tmpDir());
    const file = path.join(target, "pair_link.txt");
    await symlink(victim, tempOf(file));
    await assert.rejects(
      writePairLinkFile(target, "http://127.0.0.1:9341/?k=abc"),
      (err) => err instanceof Error && "code" in err && err.code === "RUN_TEMP_UNSAFE",
    );
    assert.equal(await readFile(victim, "utf8"), "ORIGINAL");
  },
);

test(
  "writeStackFile refuses a symlink at its temp path and leaves the target untouched",
  { skip: skipSymlinks },
  async () => {
    const { victim, target } = await planted(await tmpDir());
    const home = path.dirname(target);
    const file = path.join(target, "stack.json");
    await symlink(victim, tempOf(file));
    const record = {
      pid: process.pid,
      agentPort: 9340,
      agentTokenFile: path.join(target, "agent.token"),
      startedAt: new Date().toISOString(),
    };
    await assert.rejects(
      writeStackFile(home, record),
      (err) => err instanceof Error && "code" in err && err.code === "RUN_TEMP_UNSAFE",
    );
    assert.equal(await readFile(victim, "utf8"), "ORIGINAL");
  },
);

test("a destination symlink is still replaced, not followed", { skip: skipSymlinks }, async () => {
  const { victim, target } = await planted(await tmpDir());
  const file = path.join(target, "agent.token");
  await symlink(victim, file);
  await writeAgentToken(file, "cd".repeat(24));
  const info = await lstat(file);
  assert.equal(info.isSymbolicLink(), false);
  assert.equal(await readFile(file, "utf8"), `${"cd".repeat(24)}\n`);
  assert.equal(await readFile(victim, "utf8"), "ORIGINAL");
});
