/* eslint-disable n/no-process-exit -- a child fixture must exit with protocol codes */
/**
 * Fake GATE child for supervisor tests — speaks the PLAN §5.7 boot protocol.
 * The supervisor spawns `node <this file>` and writes ONE JSON boot line to stdin.
 *
 * Boot message validated here (unknown keys rejected, tokens 24-64 hex):
 *   { role:"gate", config, secrets:{ agentToken, phoneToken }, sites, startSite, vaultDir, outDir }
 *
 * Stdout JSON lines: {"event":"ready","port":n} once listening on 127.0.0.1,
 * {"event":"stopped","reason":...} before exit. Routes: POST /<token>/close (200 then exit 0),
 * GET /<token>/status. stdin EOF -> stopped + exit 0.
 *
 * Scenario flags (appended by the test spawn wrapper; they never carry secrets):
 *   --reject-boot          exit 2 when the boot message arrives (invalid boot)
 *   --silent               never emit ready (readiness timeout scenario)
 *   --stdout-flood=BYTES   write BYTES "x" without a newline, then never emit ready
 *   --noisy-stderr=HEX     print HEX on stderr, then never emit ready
 *   --die-after=MS         exit 1 MS after ready (child crash scenario)
 *
 * On exit it appends {"code":N,"bootLines":M} to $FAKE_CHILD_STATE/gate.json so tests can
 * assert the boot message was exactly one line and stdin stayed open until shutdown.
 */

import { appendFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";

const argv = process.argv.slice(2);
/** @param {string} name @returns {string | null} */
const flag = (name) => {
  const f = argv.find((a) => a.startsWith(`--${name}=`));
  return f === undefined ? null : f.slice(name.length + 3);
};
/** @param {string} name @returns {boolean} */
const has = (name) => argv.includes(`--${name}`);

const stateDir = process.env.FAKE_CHILD_STATE ?? "";
let bootLines = 0;
/** @type {Record<string, any> | null} */
let boot = null;
let started = false;

const HEX_RE = /^[0-9a-f]{24,64}$/;
/** @param {string} msg @returns {never} */
function fail(msg) {
  process.stderr.write(`${JSON.stringify({ level: "error", msg })}\n`);
  process.exit(2);
}
/**
 * @param {Record<string, unknown>} so
 * @returns {void}
 */
function checkSecrets(so) {
  if (Object.keys(so).sort().join(",") !== "agentToken,phoneToken") fail("secrets keys");
  if (!HEX_RE.test(String(so.agentToken)) || !HEX_RE.test(String(so.phoneToken)))
    fail("token shape");
}

/**
 * @param {Record<string, unknown>} o
 * @param {string[]} fields
 * @returns {void}
 */
function checkStringFields(o, fields) {
  for (const k of fields) {
    if (typeof o[k] !== "string" || o[k] === "") fail(`${k} must be a non-empty string`);
  }
}

/**
 * @param {unknown} b
 * @returns {void}
 */
function validateBoot(b) {
  if (typeof b !== "object" || b === null || Array.isArray(b)) fail("boot not an object");
  const o = /** @type {Record<string, unknown>} */ (b);
  if (Object.keys(o).sort().join(",") !== "config,outDir,role,secrets,sites,startSite,vaultDir") {
    fail("boot keys");
  }
  if (o.role !== "gate") fail("role must be gate");
  if (typeof o.config !== "object" || o.config === null) fail("config missing");
  if (typeof o.secrets !== "object" || o.secrets === null) fail("secrets missing");
  checkSecrets(/** @type {Record<string, unknown>} */ (o.secrets));
  if (!Array.isArray(o.sites) || o.sites.some((x) => typeof x !== "string")) fail("sites");
  checkStringFields(o, ["startSite", "vaultDir", "outDir"]);
  boot = o;
}

/** @param {import("node:http").IncomingMessage} req @param {import("node:http").ServerResponse} res */
function handler(req, res) {
  const m = /^\/([0-9a-f]{24,64})\/(close|status)$/.exec(req.url ?? "");
  const tokOk =
    m !== null &&
    boot !== null &&
    (m[1] === boot.secrets.agentToken || m[1] === boot.secrets.phoneToken);
  if (!tokOk) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
    return;
  }
  const route = /** @type {RegExpExecArray} */ (m)[2];
  if (route === "status") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ state: "locked", agent: "locked", doneCount: 0 }));
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405).end();
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end('{"ok":1}');
  setTimeout(() => {
    process.stdout.write(`${JSON.stringify({ event: "stopped", reason: "close" })}\n`);
    process.exit(0);
  }, 30);
}

function start() {
  if (has("reject-boot")) fail("reject-boot scenario");
  const flood = flag("stdout-flood");
  if (flood !== null) {
    process.stdout.write("x".repeat(Number(flood)));
    return;
  }
  const noisy = flag("noisy-stderr");
  if (noisy !== null) process.stderr.write(`${noisy}\n`);
  if (has("silent") || noisy !== null) return; // never ready
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    process.stdout.write(`${JSON.stringify({ event: "ready", port })}\n`);
    const dieAfter = flag("die-after");
    if (dieAfter !== null) setTimeout(() => process.exit(1), Number(dieAfter));
  });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (line.trim() === "") continue;
    bootLines += 1;
    if (bootLines > 1) fail("more than one boot line");
    try {
      validateBoot(JSON.parse(line));
    } catch {
      fail("boot line is not valid JSON");
    }
    if (!started) {
      started = true;
      start();
    }
  }
});
process.stdin.on("end", () => {
  process.stdout.write(`${JSON.stringify({ event: "stopped", reason: "stdin-eof", bootLines })}\n`);
  process.exit(0);
});
process.on("exit", (code) => {
  if (stateDir === "") return;
  try {
    appendFileSync(path.join(stateDir, "gate.json"), `${JSON.stringify({ code, bootLines })}\n`);
  } catch {
    // test-state write is best effort
  }
});
