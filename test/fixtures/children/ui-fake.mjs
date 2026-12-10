/* eslint-disable n/no-process-exit -- a child fixture must exit with protocol codes */
/**
 * Fake UI child for supervisor tests — speaks the PLAN §5.7 boot protocol.
 * The supervisor spawns `node <this file>` and writes ONE JSON boot line to stdin.
 *
 * Boot message validated here (unknown keys rejected, secrets 24-64 hex):
 *   { role:"ui", config, secrets:{ phoneToken, pairKey }, gatePort, vaultDir, uiHosts, siteLabels }
 *
 * Stdout JSON lines: {"event":"ready","port":n} once listening on 127.0.0.1,
 * {"event":"paired","count":n} when a phone paired (supervisor pair-window watch),
 * {"event":"stopped","reason":...} before exit. Route: GET /open -> {"open":true,...}.
 * stdin EOF -> stopped + exit 0.
 *
 * Scenario flags (appended by the test spawn wrapper; they never carry secrets):
 *   --reject-boot          exit 2 when the boot message arrives
 *   --silent               never emit ready
 *   --die-after=MS         exit 1 MS after ready (child crash scenario)
 *   --pair-after=MS        emit {"event":"paired","count":1} MS after ready
 *
 * On exit it appends {"code":N,"bootLines":M} to $FAKE_CHILD_STATE/ui.json.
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
  if (Object.keys(so).sort().join(",") !== "pairKey,phoneToken") fail("secrets keys");
  if (!HEX_RE.test(String(so.pairKey)) || !HEX_RE.test(String(so.phoneToken))) fail("secret shape");
}

/**
 * @param {Record<string, unknown>} o
 * @returns {void}
 */
function checkMisc(o) {
  if (!Number.isInteger(o.gatePort)) fail("gatePort must be an integer");
  if (typeof o.vaultDir !== "string" || o.vaultDir === "") fail("vaultDir");
  if (!Array.isArray(o.uiHosts) || o.uiHosts.some((x) => typeof x !== "string")) fail("uiHosts");
  if (typeof o.siteLabels !== "object" || o.siteLabels === null) fail("siteLabels");
}

/**
 * @param {unknown} b
 * @returns {void}
 */
function validateBoot(b) {
  if (typeof b !== "object" || b === null || Array.isArray(b)) fail("boot not an object");
  const o = /** @type {Record<string, unknown>} */ (b);
  if (
    Object.keys(o).sort().join(",") !== "config,gatePort,role,secrets,siteLabels,uiHosts,vaultDir"
  ) {
    fail("boot keys");
  }
  if (o.role !== "ui") fail("role must be ui");
  if (typeof o.config !== "object" || o.config === null) fail("config missing");
  if (typeof o.secrets !== "object" || o.secrets === null) fail("secrets missing");
  checkSecrets(/** @type {Record<string, unknown>} */ (o.secrets));
  checkMisc(o);
}

/** @param {import("node:http").IncomingMessage} req @param {import("node:http").ServerResponse} res */
function handler(req, res) {
  if ((req.url ?? "") === "/open" && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ open: true, until: Date.now() + 900000 }));
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
}

function start() {
  if (has("reject-boot")) fail("reject-boot scenario");
  if (has("silent")) return; // never ready
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    process.stdout.write(`${JSON.stringify({ event: "ready", port })}\n`);
    const pairAfter = flag("pair-after");
    if (pairAfter !== null) {
      setTimeout(
        () => process.stdout.write(`${JSON.stringify({ event: "paired", count: 1 })}\n`),
        Number(pairAfter),
      );
    }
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
    appendFileSync(path.join(stateDir, "ui.json"), `${JSON.stringify({ code, bootLines })}\n`);
  } catch {
    // test-state write is best effort
  }
});
