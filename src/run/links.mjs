/**
 * Pairing-link construction and the pair-link file (PLAN §5.7, I9).
 *
 * Invariants this module protects:
 * - The link is `<baseUrl>/?k=<pairKey>` plus an optional `#<ui.pairFragment>`; the pair key
 *   is the only secret allowed in a URL (one-use by default, I1).
 * - `writePairLinkFile` writes `<runDir>/pair_link.txt` atomically (temp + rename) with mode
 *   0600 and REPLACES a stale file from a hard-killed previous run.
 * - The link VALUE is never printed by this module or the supervisor: only
 *   `READY pair_link_file=<path>` reaches stdout/logs (I9).
 */

import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { ConfigError } from "../errors.mjs";
import { HEX_SECRET_RE } from "./tokens.mjs";

const FRAGMENT_RE = /^[A-Za-z0-9._~-]{1,64}$/;

/**
 * @param {string} runDir
 * @returns {string} Absolute path of the pair-link file.
 */
export function pairLinkFilePath(runDir) {
  return path.join(runDir, "pair_link.txt");
}

/**
 * Build the pairing link URL. `baseUrl` is `https://<dns-name>:<servePort>` for
 * tailscale-serve or `http://127.0.0.1:<ui.port>` otherwise (PLAN §5.7).
 *
 * @param {object} opts
 * @param {string} opts.baseUrl Origin only (scheme://host[:port]); any path is replaced by `/`.
 * @param {string} opts.pairKey 24-64 hex chars.
 * @param {string | null} [opts.fragment] Optional `#fragment` from `ui.pairFragment`.
 * @returns {string} The full pair link (contains the one-use pair key).
 * @throws {ConfigError} On a bad baseUrl, pairKey or fragment.
 */
export function buildPairLink({ baseUrl, pairKey, fragment = null }) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch (err) {
    throw new ConfigError(`buildPairLink: baseUrl is not a valid URL: ${baseUrl}`, { cause: err });
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ConfigError(`buildPairLink: baseUrl must be http(s), got ${url.protocol}`);
  }
  if (typeof pairKey !== "string" || !HEX_SECRET_RE.test(pairKey)) {
    throw new ConfigError("buildPairLink: pairKey must be 24-64 hex chars");
  }
  if (fragment !== null && (typeof fragment !== "string" || !FRAGMENT_RE.test(fragment))) {
    throw new ConfigError("buildPairLink: fragment must match ^[A-Za-z0-9._~-]{1,64}$ or be null");
  }
  url.pathname = "/";
  url.search = `?k=${pairKey}`;
  url.hash = fragment === null ? "" : fragment;
  return url.toString();
}

/**
 * Atomically write the pair-link file (mode 0600) into the run dir, replacing any stale file.
 *
 * @param {string} runDir `<home>/run` (created 0700 when missing).
 * @param {string} link The link from buildPairLink (written verbatim; never logged).
 * @returns {Promise<string>} The path of the written file.
 */
export async function writePairLinkFile(runDir, link) {
  if (typeof link !== "string" || link === "" || link.includes("\n")) {
    throw new ConfigError("writePairLinkFile: link must be a non-empty single-line string");
  }
  await mkdir(runDir, { recursive: true, mode: 0o700 });
  const file = pairLinkFilePath(runDir);
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${link}\n`, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
  await chmod(file, 0o600);
  return file;
}

/**
 * Remove the pair-link file (shutdown); a missing file is not an error.
 *
 * @param {string} runDir
 * @returns {Promise<void>}
 */
export async function removePairLinkFile(runDir) {
  await rm(pairLinkFilePath(runDir), { force: true });
}
