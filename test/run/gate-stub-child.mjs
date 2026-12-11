/* eslint-disable n/no-process-exit -- a child fixture must exit with protocol codes */
/**
 * Minimal GATE child for the real-UI supervisor integration test.
 *
 * It speaks the PLAN §5.7 boot protocol just enough for the supervisor: one JSON boot line on
 * stdin, `{"event":"ready","port":n}` on stdout, `POST /<token>/pair` -> 200 (so the real UI can
 * pair), `POST /<token>/close` -> 200 + stopped + exit 0, stdin EOF -> stopped + exit 0.
 * It deliberately does not validate the boot message; the real gate's own tests cover that.
 */

import { appendFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";

let started = false;

/**
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @returns {void}
 */
function handler(req, res) {
  const match = /^\/([0-9a-f]{24,64})\/([a-z-]+)$/.exec(req.url ?? "");
  if (match === null) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
    return;
  }
  const route = match[2];
  if (route === "status") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ state: "locked", agent: "locked", doneCount: 0 }));
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405, { "content-type": "text/plain" });
    res.end();
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end('{"ok":1}');
  if (route === "close") {
    // The real gate runs its bounded vault save AFTER flushing the 200. FAKE_VAULT_SAVE_MS
    // models a slow save so the supervisor test can prove it does not end stdin too early.
    const saveMs = Number(process.env.FAKE_VAULT_SAVE_MS ?? "0");
    setTimeout(() => {
      if (saveMs > 0) {
        const stateDir = process.env.FAKE_CHILD_STATE ?? ".";
        appendFileSync(
          path.join(stateDir, "vault-saved.json"),
          `${JSON.stringify({ savedAt: Date.now(), saveMs })}\n`,
        );
      }
      process.stdout.write(`${JSON.stringify({ event: "stopped", reason: "close" })}\n`);
      process.exit(0);
    }, 20 + saveMs);
  }
}

function start() {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    process.stdout.write(`${JSON.stringify({ event: "ready", port })}\n`);
  });
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  if (started) return;
  const newline = buffer.indexOf("\n");
  if (newline === -1) return;
  started = true;
  start();
});
process.stdin.on("end", () => {
  process.stdout.write(`${JSON.stringify({ event: "stopped", reason: "stdin-eof" })}\n`);
  process.exit(0);
});
