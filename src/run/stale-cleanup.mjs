/**
 * Removal of stale stack artifacts under `<home>/run`.
 *
 * Invariants this module protects:
 * - Only files that resolve inside `<home>/run` are ever deleted; an `agentTokenFile` path
 *   pointing elsewhere (for example an old `--home`-relative token) is left untouched.
 * - Individual removals are best effort per file (`force`), so a missing file is not an
 *   error and one failure cannot hide the rest.
 */

import { rm } from "node:fs/promises";
import path from "node:path";

/**
 * @param {string} runDir
 * @param {string} file
 * @returns {boolean} True when `file` resolves inside `runDir`.
 */
function isInsideRun(runDir, file) {
  const relative = path.relative(runDir, path.resolve(file));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * Delete the stale record and the run-dir files it points at. Files outside `<home>/run`
 * (for example an old `--home`-relative token path) are never touched.
 *
 * @param {string} home
 * @param {import("./stack-file.mjs").StackFile} record
 * @param {string} stackPath
 * @returns {Promise<void>}
 */
export async function removeStaleRunFiles(home, record, stackPath) {
  const runDir = path.resolve(home, "run");
  const candidates = new Set([
    path.resolve(stackPath),
    path.join(runDir, "agent.token"),
    path.join(runDir, "pair_link.txt"),
  ]);
  if (typeof record.agentTokenFile === "string")
    candidates.add(path.resolve(record.agentTokenFile));
  for (const file of candidates) {
    if (!isInsideRun(runDir, file)) continue;
    await rm(file, { force: true });
  }
}
