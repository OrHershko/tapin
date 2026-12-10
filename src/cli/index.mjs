#!/usr/bin/env node

/**
 * tapin command-line entry point.
 *
 * This is the only module allowed to print or terminate the process (PLAN §3). The scaffold
 * only answers version queries; later tasks add start/status/close/wait/sites/mcp commands.
 */

const VERSION = "0.1.0-dev";
const USAGE = "usage: tapin <command> [options]";

const args = process.argv.slice(2);

if (args.includes("--version") || args.includes("-v")) {
  process.stdout.write(`tapin ${VERSION} (scaffold)\n`);
} else {
  process.stdout.write(`${USAGE}\n`);
}
