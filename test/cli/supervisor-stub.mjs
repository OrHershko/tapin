/* eslint-disable n/no-process-exit -- a child fixture must stay alive and exit on demand */
/**
 * Minimal supervisor-shaped child for the `tapin close` fallback tests.
 *
 * It only has to be a live pid that the test injects as the recorded tapin supervisor. On
 * SIGTERM it emulates the supervisor's stop-all cleanup (remove the files named by
 * `CLOSE_STUB_CLEANUP`, separated by `path.delimiter`) and exits 0. With
 * `CLOSE_STUB_IGNORE_SIGTERM=1` it ignores SIGTERM so a test can drive the SIGKILL escalation.
 */

import { rmSync } from "node:fs";
import path from "node:path";

const files = (process.env.CLOSE_STUB_CLEANUP ?? "")
  .split(path.delimiter)
  .filter((file) => file !== "");

/** @returns {void} */
function cleanup() {
  for (const file of files) {
    try {
      rmSync(file, { force: true });
    } catch {
      // best effort in a fixture
    }
  }
}

process.on("SIGTERM", () => {
  if (process.env.CLOSE_STUB_IGNORE_SIGTERM === "1") return;
  cleanup();
  process.exit(0);
});
process.on("SIGINT", () => {
  cleanup();
  process.exit(0);
});

// Tests must not send SIGTERM before the handlers above are installed (the default action
// would kill the child and hide the SIGKILL escalation).
process.stdout.write("ready\n");

setInterval(() => {}, 1000);
