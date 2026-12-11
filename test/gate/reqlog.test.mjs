import assert from "node:assert/strict";
import test from "node:test";

import { TOKENS, call, done, startTestGate, unlockFixture } from "./support.mjs";

test("scripted requests reach reqlog through the real query-stripping helper", async (t) => {
  const pages = {
    "https://alpha.example.com/api": {
      requests: [
        {
          url: "https://alpha.example.com/api?password=hunter2&token=abc",
          queryKeys: ["password", "token"],
          method: "GET",
          resourceType: "xhr",
          headerNames: ["accept"],
          bodyKeys: null,
        },
      ],
    },
  };
  const { gate } = await startTestGate(t, { unsafe: true, pages });
  await unlockFixture(gate, TOKENS);
  await done(gate, TOKENS);

  const nav = await call(gate.port, TOKENS.agentToken, "nav", {
    body: { url: "https://alpha.example.com/api" },
  });
  assert.equal(nav.status, 200);

  const reqlog = await call(gate.port, TOKENS.agentToken, "reqlog");
  const entries = /** @type {Array<Record<string, unknown>>} */ (reqlog.json());
  assert.equal(entries.length, 1);
  assert.equal(entries[0].url, "https://alpha.example.com/api", "query values are stripped");
  assert.deepEqual(entries[0].queryKeys, ["password", "token"], "names survive");
  assert.equal(reqlog.text.includes("hunter2"), false, "no query values in the response");
  assert.equal(reqlog.text.includes("token=abc"), false);
});
