import assert from "node:assert/strict";
import test from "node:test";

import {
  FakeEngine,
  createEngine,
  createFakeEngine,
  createPermissivePolicy,
  listEngines,
} from "../../src/gate/engine/index.mjs";
import { createFakePlaywright } from "./fake-playwright.mjs";

/** @returns {import("../../src/gate/engine/types.mjs").EngineDeps} */
function deps() {
  const fake = createFakePlaywright();
  return /** @type {import("../../src/gate/engine/types.mjs").EngineDeps} */ (
    /** @type {unknown} */ ({
      playwright: fake.playwright,
      camoufox: {
        launchOptions: async (/** @type {Record<string, unknown>} */ options) => options,
      },
    })
  );
}

test("listEngines returns the two real engines in default order", () => {
  assert.deepEqual(listEngines(), ["camoufox", "chromium"]);
  const first = listEngines();
  first.push("fake");
  assert.deepEqual(listEngines(), ["camoufox", "chromium"], "callers get a copy");
});

test("createEngine builds the camoufox and chromium adapters", () => {
  assert.equal(createEngine("camoufox", deps()).name, "camoufox");
  assert.equal(createEngine("chromium", deps()).name, "chromium");
  assert.equal(typeof createEngine("chromium", deps()).launch, "function");
});

test("createEngine refuses unknown names and missing injected modules", () => {
  assert.throws(() => createEngine("webkit", deps()), /unknown engine/);
  // @ts-expect-error runtime check for callers that forget dependencies
  assert.throws(() => createEngine("chromium"), /dependencies are required/);
  // @ts-expect-error runtime check for callers that forget dependencies
  assert.throws(() => createEngine("chromium", {}), /playwright-core/);
  assert.throws(() => createEngine("camoufox", { playwright: deps().playwright }), /camoufox-js/);
});

test("the fake engine is exported for gate tests", async () => {
  assert.equal(typeof FakeEngine, "function");
  const engine = createFakeEngine();
  const session = await engine.launch({ guard: createPermissivePolicy() });
  assert.equal(session.engine, "fake");
  await session.close();
});
