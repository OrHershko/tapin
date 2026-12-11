/**
 * Path-style selection for configuration resolution.
 *
 * Invariant: when a caller injects `platform` (tests, or a future remote-config check),
 * paths resolve in THAT platform's style, never with the host's `path` module. A Windows
 * host injecting `linux` still produces POSIX paths and a POSIX host injecting `win32`
 * still produces drive-letter paths.
 */

import path from "node:path";

/**
 * @param {string} platform
 * @returns {path.PlatformPath}
 */
export function pathFor(platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

/**
 * True when any supported platform syntax treats the value as absolute.
 *
 * @param {string} value
 * @returns {boolean}
 */
export function isAbsolutePath(value) {
  return path.isAbsolute(value) || path.win32.isAbsolute(value) || path.posix.isAbsolute(value);
}
