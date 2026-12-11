/* eslint-disable n/no-process-exit -- a child fixture must stay alive and exit on demand */
/**
 * Fake live tapin supervisor for CLI tests: it only needs to look like a tapin process on
 * `/proc/<pid>/cmdline` (the basename starts with "tapin-") while a test fake agent answers
 * the status probe. It exits when its stdin closes or on SIGTERM.
 */

process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
