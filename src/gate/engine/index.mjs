/**
 * Engine registry and factory (PLAN §5.3).
 *
 * Invariants this module protects:
 * - gate code depends on the `Engine`/`Session` shapes, never on a concrete browser;
 * - creating an engine never imports or launches a browser; the caller injects the
 *   `camoufox-js` and `playwright-core` modules, so unit tests stay browser-free;
 * - only the two real engines are listed publicly; `FakeEngine` is exported for tests.
 */

import { createCamoufoxEngine } from "./camoufox.mjs";
import { createChromiumEngine } from "./chromium.mjs";
import { FakeEngine, FakeSession, createFakeEngine, createPermissivePolicy } from "./fake.mjs";

/** @typedef {import("./types.mjs").Engine} Engine */
/** @typedef {import("./types.mjs").EngineDeps} EngineDeps */

/** @type {ReadonlyArray<"camoufox" | "chromium">} */
const ENGINE_NAMES = Object.freeze(["camoufox", "chromium"]);

/** @type {Record<string, (deps: EngineDeps) => Engine>} */
const FACTORIES = {
  camoufox: createCamoufoxEngine,
  chromium: createChromiumEngine,
};

/**
 * Names accepted by `createEngine`, in default-preference order.
 *
 * @returns {string[]}
 */
export function listEngines() {
  return [...ENGINE_NAMES];
}

/**
 * Create an engine bound to injected modules. The modules are only stored; launch is
 * what makes them touch a browser process.
 *
 * @param {string} name
 * @param {EngineDeps} deps
 * @returns {Engine}
 * @throws {TypeError} For an unknown engine name or missing injected modules.
 */
export function createEngine(name, deps) {
  if (typeof name !== "string" || !Object.hasOwn(FACTORIES, name)) {
    throw new TypeError(`unknown engine: ${String(name)}`);
  }
  if (!deps || typeof deps !== "object") throw new TypeError("engine dependencies are required");
  if (!deps.playwright) throw new TypeError(`${name} engine requires the playwright-core module`);
  if (name === "camoufox" && !deps.camoufox) {
    throw new TypeError("camoufox engine requires the camoufox-js module");
  }
  return FACTORIES[name](deps);
}

export { FakeEngine, FakeSession, createFakeEngine, createPermissivePolicy };
