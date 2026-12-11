/**
 * Engine registry and factory (PLAN §5.3).
 *
 * Invariants this module protects:
 * - gate code depends on the `Engine`/`Session` shapes, never on a concrete browser;
 * - creating an engine never imports or launches a browser; the caller injects the
 *   `camoufox-js` and `playwright-core` modules, so unit tests stay browser-free;
 * - only the two real engines are listed publicly; `FakeEngine` is exported for tests.
 */

import { ConfigError } from "../../errors.mjs";
import { createCamoufoxEngine } from "./camoufox.mjs";
import { createChromiumEngine } from "./chromium.mjs";
import { FakeEngine, FakeSession, createFakeEngine, createPermissivePolicy } from "./fake.mjs";

/** @typedef {import("./types.mjs").Engine} Engine */
/** @typedef {import("./types.mjs").CamoufoxModule} CamoufoxModule */
/** @typedef {import("./types.mjs").EngineDeps} EngineDeps */
/** @typedef {import("./types.mjs").PlaywrightModule} PlaywrightModule */
/** @typedef {import("../../logger.mjs").Logger} Logger */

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

/**
 * @typedef {object} LoadEngineOptions
 * @property {Logger} [logger]
 * @property {(specifier: string) => Promise<unknown>} [importModule] Test seam (dynamic import).
 */

/**
 * Import the browser modules for one real engine and build it. `camoufox-js` is optional
 * (its `better-sqlite3` dependency can require a native build that is unavailable on a
 * Windows box without MSVC); when an install skipped it, return a clear ConfigError that
 * names the package and the alternative engine instead of leaking `ERR_MODULE_NOT_FOUND`.
 *
 * @param {string} name
 * @param {LoadEngineOptions} [options]
 * @returns {Promise<Engine>}
 * @throws {TypeError} For an unknown engine name.
 * @throws {ConfigError} When a browser module cannot be imported.
 */
export async function loadEngine(name, options = {}) {
  if (typeof name !== "string" || !Object.hasOwn(FACTORIES, name)) {
    throw new TypeError(`unknown engine: ${String(name)}`);
  }
  const importModule = options.importModule ?? ((specifier) => import(specifier));
  /** @param {unknown} error @returns {string} */
  const reason = (error) => (error instanceof Error ? error.message : String(error));
  /** @type {unknown} */
  let playwright;
  try {
    playwright = await importModule("playwright-core");
  } catch (error) {
    throw new ConfigError(
      `engine "${name}" requires the "playwright-core" package: ${reason(error)}`,
      { cause: error },
    );
  }
  /** @type {EngineDeps} */
  const deps = {
    playwright: /** @type {PlaywrightModule} */ (playwright),
  };
  if (options.logger !== undefined) deps.logger = options.logger;
  if (name === "camoufox") {
    try {
      deps.camoufox = /** @type {CamoufoxModule} */ (
        /** @type {unknown} */ (await importModule("camoufox-js"))
      );
    } catch (error) {
      throw new ConfigError(
        'engine "camoufox" needs the optional "camoufox-js" package: run "npm install" ' +
          "(it uses the shipped prebuilt binary), or select the Chromium engine with " +
          '"--engine chromium"',
        { cause: error },
      );
    }
  }
  return createEngine(name, deps);
}

export { FakeEngine, FakeSession, createFakeEngine, createPermissivePolicy };
