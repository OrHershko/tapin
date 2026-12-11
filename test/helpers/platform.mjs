/**
 * Platform helpers for the test suite.
 *
 * POSIX file modes are real on Linux/macOS and are asserted exactly. On Windows,
 * `fs.stat().mode` is synthetic: Node only maps the read-only attribute to 0o444/0o666,
 * so the 0600/0700 bits cannot be observed. Windows privacy comes from the NTFS ACL the
 * file inherits from `<home>`; checking it would require parsing localized `icacls`
 * output (out of scope). `assertPrivateMode` therefore documents that gap and still
 * asserts the entry is the expected kind of file system object, so the test is not
 * skipped: it keeps checking existence, atomicity and contents on Windows.
 */

import assert from "node:assert/strict";

/** True when exact POSIX mode bits can be observed on this host. */
export const HAS_POSIX_MODES = process.platform !== "win32";

/**
 * Assert that a file/directory is private.
 *
 * @param {import("node:fs").Stats} stat
 * @param {number} expected POSIX mode, e.g. 0o600 or 0o700.
 * @param {string} [label]
 * @returns {void}
 */
export function assertPrivateMode(stat, expected, label = "entry") {
  if (HAS_POSIX_MODES) {
    assert.equal(stat.mode & 0o777, expected, `${label}: expected mode 0${expected.toString(8)}`);
    return;
  }
  // Windows: no POSIX bits. Keep the object-kind assertion; the mode itself is documented
  // as untestable here rather than silently ignored.
  assert.equal(stat.isFile() || stat.isDirectory(), true, `${label}: exists as a file/directory`);
}
