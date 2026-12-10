/**
 * Public library entry point for tapin.
 *
 * Later tasks add vault, config and gate modules; this file is the supported `exports` target
 * in `package.json` and must stay a thin re-export surface.
 */

export * from "./errors.mjs";
export * from "./logger.mjs";
