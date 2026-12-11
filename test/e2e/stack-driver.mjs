/**
 * Test driver spawned by `test/e2e/stack-kill.test.mjs` (not a test file itself).
 *
 * Runs the REAL supervisor (`src/run/supervisor.mjs`) in this process with real child
 * spawning, prints the supervisor's own `READY ...` line plus a `CHILDREN <pid> <pid>` line
 * so the test can `kill -9` the supervisor and watch the children. No browser is launched
 * (the gate only launches an engine at unlock, which this driver never does).
 *
 * Usage: node test/e2e/stack-driver.mjs <home-dir>
 */

import { spawn } from "node:child_process";
import net from "node:net";
import { fileURLToPath } from "node:url";

import { createLogger } from "../../src/logger.mjs";
import { createSupervisor } from "../../src/run/supervisor.mjs";
import { makeConfig } from "../gate/support.mjs";

const home = process.argv[2];
if (!home) throw new Error("usage: stack-driver.mjs <home-dir>");
const sitesDir = fileURLToPath(new URL("../fixtures/sites/ok", import.meta.url));

/** The boot validator requires a real ui.port, so reserve a free one up front. */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = /** @type {import("node:net").AddressInfo} */ (server.address()).port;
      server.close(() => resolve(port));
    });
  });
}

const config = /** @type {import("../../src/config.mjs").Config} */ (
  /** @type {unknown} */ (
    makeConfig({
      home,
      sitesDir,
      gate: { port: 0 },
      ui: { port: await freePort() },
    })
  )
);

/** @type {number[]} */
const childPids = [];
const deps = {
  /**
   * @param {string} line
   * @returns {void}
   */
  print: (line) => {
    process.stdout.write(`${line}\n`);
    if (line.startsWith("READY")) {
      process.stdout.write(`CHILDREN ${childPids.join(" ")}\n`);
    }
  },
  /**
   * @param {string} cmd
   * @param {string[]} args
   * @param {import("node:child_process").SpawnOptions} opts
   * @returns {import("node:child_process").ChildProcess}
   */
  spawn: (cmd, args, opts) => {
    const child = spawn(cmd, args, opts);
    if (child.pid !== undefined) childPids.push(child.pid);
    return /** @type {import("node:child_process").ChildProcess} */ (child);
  },
  logger: createLogger({ level: "warn", sink: (line) => process.stderr.write(`${line}\n`) }),
};

const supervisor = createSupervisor({
  config,
  siteIds: ["alpha"],
  deps: /** @type {import("../../src/run/types.mjs").SupervisorDeps} */ (
    /** @type {unknown} */ (deps)
  ),
});
supervisor.run().then((result) => {
  process.stdout.write(`DONE ${JSON.stringify(result)}\n`);
  process.exitCode = result.code;
});
