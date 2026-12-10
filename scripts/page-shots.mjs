/**
 * Visual-test helper for the phone page (docs/ui-page.md): serves the rendered page with
 * a stub backend on 127.0.0.1 and prints the URL. Screenshots are taken by the
 * controller on a machine with a browser — this script only serves.
 *
 * Usage: node scripts/page-shots.mjs [port]     (default port 8080, or $PORT)
 * Env:   STUB_STATE=unlocked   show the streamed-browser view instead of the gate
 *        STUB_PASSKEY=1       pretend a passkey is registered (passkey button visible)
 *
 * The stub answers the same routes/JSON shapes the UI server exposes (docs/api.md §3):
 * GET mode/status/enroll/frame, POST tap/type/key/scroll/goto/back/done/login/lock and
 * unlock/enroll/passkey-* all answer {"ok":1}.
 */

import http from "node:http";

import { assets, renderPage } from "../src/ui/page/index.mjs";

const port = Number(process.argv[2] || process.env.PORT || 8080);
const state = process.env.STUB_STATE === "unlocked" ? "unlocked" : "locked";
const withPasskey = process.env.STUB_PASSKEY === "1";

// Same CSP the UI server sends (PLAN §5.7 / task contract).
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; " +
  "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const SITES = { github: "GitHub", example: "Example" };
// 1x1 GIF, only so the <img> has something to decode in the stubbed frame.
const PIXEL = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

const PASSKEY = {
  credentialId: "c3R1Yi1jcmVkZW50aWFsLWlk",
  rpId: "127.0.0.1",
  prfSalt: Buffer.alloc(16, 1).toString("base64"),
};

/**
 * @param {http.ServerResponse} res
 * @param {number} code
 * @param {Record<string, unknown>} obj
 */
function json(res, code, obj) {
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(obj));
}

/**
 * @returns {Record<string, unknown>} the stubbed GET status payload
 */
function statusPayload() {
  const base = {
    host: "",
    title: "",
    fp: null,
    loggedIn: false,
    captured: 0,
    taps: 0,
    vault: true,
  };
  if (state === "unlocked") {
    return {
      ...base,
      state: "unlocked",
      host: "example.com",
      title: "Example",
      loggedIn: true,
      taps: 2,
      agent: "open",
      expiresAt: new Date(Date.now() + 30 * 60000).toISOString(),
      sites: ["github"],
    };
  }
  return {
    ...base,
    state: "locked",
    agent: "locked",
    expiresAt: null,
    sites: ["github", "example"],
  };
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} path request path without query
 * @param {string} route first path segment ("" for /)
 */
function handle(req, res, path, route) {
  if (route === "" && req.method === "GET") return servePage(res);
  if (path.startsWith("/assets/") && req.method === "GET") return serveAsset(res, path.slice(1));
  if (req.method === "GET") return serveGet(res, route);
  if (req.method === "POST") return json(res, 200, { ok: 1 });
  res.writeHead(404).end("no");
}

/**
 * @param {http.ServerResponse} res
 */
function servePage(res) {
  const html = renderPage({
    locale: process.env.STUB_LOCALE || "en",
    siteLabels: SITES,
    doneRedirect: null,
    nonce: "0123456789abcdef",
  });
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": CSP,
  });
  res.end(html);
}

/**
 * @param {http.ServerResponse} res
 * @param {string} route
 */
function serveAsset(res, route) {
  const asset = assets.get("/" + route);
  if (!asset) {
    res.writeHead(404).end("no");
    return;
  }
  res.writeHead(200, { "content-type": asset.type, "cache-control": "no-store" });
  res.end(asset.body);
}

/**
 * @param {http.ServerResponse} res
 * @param {string} route
 */
function serveGet(res, route) {
  if (route === "mode")
    return json(res, 200, { enrolled: true, passkey: withPasskey ? PASSKEY : null });
  if (route === "status") return json(res, 200, statusPayload());
  if (route === "enroll") {
    return json(res, 200, {
      secret: "JBSWY3DPEHPK3PXP",
      uri: "otpauth://totp/tapin?secret=JBSWY3DPEHPK3PXP",
    });
  }
  if (route === "frame") {
    res.writeHead(200, {
      "content-type": "image/gif",
      "x-vw": "430",
      "x-vh": "860",
      "cache-control": "no-store",
    });
    res.end(PIXEL);
    return;
  }
  res.writeHead(404).end("no");
}

const server = http.createServer((req, res) => {
  try {
    const path = (req.url || "/").split("?")[0];
    handle(req, res, path, path.split("/").filter(Boolean)[0] || "");
  } catch {
    if (!res.headersSent) res.writeHead(500);
    res.end("stub error");
  }
});

server.listen(port, "127.0.0.1", () => {
  process.stdout.write(
    `page-shots: serving the phone page at http://127.0.0.1:${port}/ ` +
      `(state=${state}, locale=${process.env.STUB_LOCALE || "en"}, passkey=${withPasskey})\n` +
      "STUB_STATE=unlocked STUB_LOCALE=he STUB_PASSKEY=1 node scripts/page-shots.mjs 8080\n",
  );
});
