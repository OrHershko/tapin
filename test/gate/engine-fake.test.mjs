import assert from "node:assert/strict";
import test from "node:test";

import { GuardError } from "../../src/errors.mjs";
import {
  FakeEngine,
  FakeSession,
  createFakeEngine,
  createPermissivePolicy,
} from "../../src/gate/engine/fake.mjs";
import { createGuardPolicy } from "../../src/gate/guard.mjs";

/** @param {string} url @param {string} [text] */
function scriptedPage(url, text = "hello") {
  return {
    url,
    page: {
      title: "title",
      text,
      requests: [
        {
          url: `${url}?q=secret`,
          queryKeys: ["q"],
          method: "GET",
          resourceType: "document",
          headerNames: ["accept"],
          bodyKeys: null,
        },
      ],
    },
  };
}

test("fake session enforces the main-frame policy instead of acting unguarded", async () => {
  const policy = createGuardPolicy({ hostRegexes: [/^example\.com$/] });
  const engine = new FakeEngine({ policy });
  const session = await engine.launch({ guard: policy });
  await session.goto("https://example.com/");
  await assert.rejects(session.goto("https://elsewhere.test/"), GuardError);
  await assert.rejects(session.goto("http://example.com/"), GuardError);
  await assert.rejects(session.goto("https://127.0.0.1/"), GuardError);
});

test("a launch guard overrides the engine default", async () => {
  const engine = new FakeEngine({
    pages: { "https://example.com/": { text: "page" } },
  });
  const policy = createGuardPolicy({ hostRegexes: [/^example\.com$/] });
  const session = await engine.launch({ guard: policy });
  await session.goto("https://example.com/");
  assert.equal(await session.text(), "page");
});

test("scripted pages drive text, screenshots and request capture", async () => {
  const { url, page } = scriptedPage("https://example.com/", "scripted text");
  const engine = createFakeEngine({ pages: { [url]: page } });
  const session = await engine.launch({ guard: createPermissivePolicy() });
  /** @type {import("../../src/gate/engine/types.mjs").RequestInfo[]} */
  const captured = [];
  const off = session.onRequest((request) => captured.push(request));

  await session.goto(url);
  assert.equal(await session.text(), "scripted text");
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, url);
  assert.deepEqual(captured[0].queryKeys, ["q"]);
  off();
  await session.goto(url);
  assert.equal(captured.length, 1, "unsubscribe stops capture");

  const jpeg = await session.screenshot();
  assert.ok(Buffer.isBuffer(jpeg));
  assert.deepEqual([...jpeg.subarray(0, 2)], [0xff, 0xd8]);
  assert.deepEqual(await session.screenshot(), jpeg);
});

test("history, input methods and metadata are recorded", async () => {
  const engine = new FakeEngine();
  const session = await engine.launch({ guard: createPermissivePolicy() });
  await session.goto("https://example.com/a");
  await session.goto("https://example.com/b");
  assert.equal(session.currentUrl(), "https://example.com/b");
  await session.back();
  assert.equal(session.currentUrl(), "https://example.com/a");

  await session.click("Sign in", { text: true, exact: true, nth: 1 });
  await session.type("secret", { selector: "#password", clear: true });
  await session.press("Enter");
  await session.scroll(0, 200);
  assert.ok(
    engine.calls.some((call) => call.method === "click"),
    "the shared call log sees session calls",
  );
  assert.ok(session instanceof FakeSession);
});

test("storage state and cookies are copied, not shared", async () => {
  const engine = new FakeEngine({
    storageState: {
      cookies: [
        {
          name: "sid",
          value: "v",
          domain: "example.com",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: true,
        },
      ],
      origins: [{ origin: "https://example.com", localStorage: [{ name: "k", value: "v" }] }],
    },
    cookies: [
      {
        name: "sid",
        value: "v",
        domain: "example.com",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: true,
      },
    ],
  });
  const session = await engine.launch({ guard: createPermissivePolicy() });
  const first = await session.storageState();
  first.cookies[0].value = "changed";
  first.origins[0].localStorage[0].value = "changed";
  const second = await session.storageState();
  assert.equal(second.cookies[0].value, "v");
  assert.equal(second.origins[0].localStorage[0].value, "v");
  const cookies = await session.cookies();
  cookies[0].value = "changed";
  assert.equal((await session.cookies())[0].value, "v");
});

test("close is idempotent and later calls fail", async () => {
  const engine = new FakeEngine();
  const session = await engine.launch({ guard: createPermissivePolicy() });
  await session.close();
  await session.close();
  await assert.rejects(session.goto("https://example.com/"), /after close/);
  assert.equal(engine.calls.filter((call) => call.method === "close").length, 1);
});

test("launch requires a guard policy when the engine has no default", async () => {
  const engine = new FakeEngine();
  await assert.rejects(
    // @ts-expect-error runtime check for callers that forget the policy
    engine.launch({}),
    /requires a guard policy/,
  );
});
