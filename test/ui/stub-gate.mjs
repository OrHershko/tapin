/**
 * In-test stub of the gate's phone-token routes. Records requests and answers the routes the UI
 * calls; tests can override any route response.
 */

import http from "node:http";

/**
 * @typedef {object} StubResponse
 * @property {number} [status]
 * @property {Record<string, string>} [headers]
 * @property {string | Buffer} [body]
 * @property {number} [delayMs] Answer after a delay (widens a concurrent-pairing race).
 */

/**
 * @typedef {object} StubRequest
 * @property {string} method
 * @property {string} path
 * @property {string} route
 * @property {string} token
 * @property {Record<string, string | string[] | undefined>} headers
 * @property {unknown} body
 * @property {string} raw Raw request body, for "must not contain the passphrase" assertions.
 */

/**
 * @typedef {object} StubGate
 * @property {number} port
 * @property {StubRequest[]} requests
 * @property {(route: string, response: StubResponse) => void} setResponse
 * @property {(route: string) => StubRequest | undefined} last
 * @property {() => void} reset
 * @property {() => Promise<void>} close
 */

/**
 * @param {string} text
 * @returns {unknown}
 */
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * @param {StubRequest} record
 * @param {import("node:http").ServerResponse} res
 * @param {Map<string, StubResponse>} responses
 * @returns {void}
 */
function answer(record, res, responses) {
  const custom = responses.get(record.route);
  /** @returns {void} */
  const write = () => {
    if (custom) {
      res.writeHead(custom.status ?? 200, custom.headers ?? { "content-type": "application/json" });
      res.end(custom.body ?? "{}");
      return;
    }
    if (record.route === "frame") {
      res.writeHead(200, { "content-type": "image/jpeg", "x-vw": "430", "x-vh": "860" });
      res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      return;
    }
    res.setHeader("content-type", "application/json");
    if (record.route === "status") {
      res.end(
        JSON.stringify({
          state: "locked",
          expiresAt: null,
          host: "secret.example",
          title: "secret title",
          sites: ["alpha"],
        }),
      );
      return;
    }
    res.end('{"ok":1}');
  };
  if (custom?.delayMs) setTimeout(write, custom.delayMs);
  else write();
}

/**
 * @param {StubRequest[]} requests
 * @param {Map<string, StubResponse>} responses
 * @returns {import("node:http").RequestListener}
 */
function makeHandler(requests, responses) {
  return (req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const match = /^\/([0-9a-f]+)\/([a-z-]*)$/.exec(req.url || "");
      /** @type {StubRequest} */
      const record = {
        method: req.method || "",
        path: req.url || "",
        route: match ? match[2] : "",
        token: match ? match[1] : "",
        headers: req.headers,
        body: parseJson(body),
        raw: body,
      };
      requests.push(record);
      answer(record, res, responses);
    });
  };
}

/**
 * @returns {Promise<StubGate>}
 */
export async function startStubGate() {
  /** @type {StubRequest[]} */
  const requests = [];
  /** @type {Map<string, StubResponse>} */
  const responses = new Map();
  const server = http.createServer(makeHandler(requests, responses));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  let closed = false;
  return {
    port,
    requests,
    setResponse(route, response) {
      responses.set(route, response);
    },
    last(route) {
      for (let i = requests.length - 1; i >= 0; i -= 1) {
        if (requests[i].route === route) return requests[i];
      }
      return undefined;
    },
    reset() {
      requests.length = 0;
      responses.clear();
    },
    close() {
      if (closed) return Promise.resolve();
      closed = true;
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
