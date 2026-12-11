/**
 * R2-14: predictable `<file>.<pid>.tmp` names must not be followed if a symlink is planted.
 * The destination symlink behaviour (rename replaces it) must stay as it was.
 */

import assert from "node:assert/strict";
import { link, lstat, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { writeAgentToken } from "../../src/run/children.mjs";
import { writePairLinkFile } from "../../src/run/links.mjs";
import { writeStackFile } from "../../src/run/stack-file.mjs";

/** @returns {Promise<string>} */
async function tmpDir() {
  return mkdtemp(path.join(os.tmpdir(), "tapin-temp-"));
}

/** @param {unknown} err @returns {string} */
function codeOf(err) {
  return err && typeof err === "object" && "code" in err ? String(err.code) : "";
}

/**
 * Plant a link at `linkPath` that the writer must refuse or replace, never follow.
 *
 * Windows without Developer Mode cannot create file symlinks (EPERM). Two equivalents keep
 * the same security check runnable without a privilege: a directory junction is still a
 * symlink to `lstat()`, and a hard link shares the victim's inode exactly like a symlink
 * target would. Both are replaced/refused by rename, never written through.
 *
 * @param {string} linkPath
 * @param {string} target
 * @param {"junction" | "hardlink"} fallback
 * @returns {Promise<void>}
 */
async function plantLink(linkPath, target, fallback) {
  try {
    await symlink(target, linkPath);
  } catch (err) {
    const code = codeOf(err);
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw err;
    if (fallback === "junction") await symlink(path.dirname(target), linkPath, "junction");
    else await link(target, linkPath);
  }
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

test("writeAgentToken refuses a link at its temp path and leaves the target untouched", async () => {
  const { victim, target } = await planted(await tmpDir());
  const file = path.join(target, "agent.token");
  await plantLink(tempOf(file), victim, "junction");
  await assert.rejects(
    writeAgentToken(file, "ab".repeat(24)),
    (err) => err instanceof Error && "code" in err && err.code === "RUN_TEMP_UNSAFE",
  );
  assert.equal(await readFile(victim, "utf8"), "ORIGINAL");
});

test("writePairLinkFile refuses a link at its temp path and leaves the target untouched", async () => {
  const { victim, target } = await planted(await tmpDir());
  const file = path.join(target, "pair_link.txt");
  await plantLink(tempOf(file), victim, "junction");
  await assert.rejects(
    writePairLinkFile(target, "http://127.0.0.1:9341/?k=abc"),
    (err) => err instanceof Error && "code" in err && err.code === "RUN_TEMP_UNSAFE",
  );
  assert.equal(await readFile(victim, "utf8"), "ORIGINAL");
});

test("writeStackFile refuses a link at its temp path and leaves the target untouched", async () => {
  const { victim, target } = await planted(await tmpDir());
  const home = path.dirname(target);
  const file = path.join(target, "stack.json");
  await plantLink(tempOf(file), victim, "junction");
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
});

test("a destination link is still replaced, not followed", async () => {
  const { victim, target } = await planted(await tmpDir());
  const file = path.join(target, "agent.token");
  await plantLink(file, victim, "hardlink");
  await writeAgentToken(file, "cd".repeat(24));
  const info = await lstat(file);
  assert.equal(info.isSymbolicLink(), false);
  assert.equal(await readFile(file, "utf8"), `${"cd".repeat(24)}\n`);
  assert.equal(await readFile(victim, "utf8"), "ORIGINAL");
});
