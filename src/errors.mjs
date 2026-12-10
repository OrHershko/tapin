/**
 * Typed errors for tapin.
 *
 * Invariants this module protects (PLAN §3): library code throws these errors instead of
 * calling `process.exit` or printing. `TapinError#toJSON` never exposes a stack trace, a cause
 * chain, or secret-looking text. The logger uses `serializeError` (re-exported below) when it
 * needs a debug-level stack or a one-level cause.
 */

import { redactText } from "./logger.mjs";

/**
 * Options accepted by every tapin error.
 *
 * @typedef {object} TapinErrorOptions
 * @property {string} [code] Stable machine-readable code (base class only).
 * @property {unknown} [cause] Original error or value, available as `error.cause`.
 */

/**
 * @typedef {object} TapinErrorJSON
 * @property {string} name
 * @property {string} code
 * @property {string} message
 */

/** Base class for all tapin errors. */
export class TapinError extends Error {
  /**
   * @param {string} message Human-readable message; must not contain secrets.
   * @param {TapinErrorOptions} [options]
   */
  constructor(message, options = {}) {
    super(message, { cause: options.cause });
    this.name = "TapinError";
    /** @type {string} */
    this.code = options.code ?? "TAPIN_ERROR";
  }

  /**
   * Safe JSON representation: no stack, no cause, and secret-looking message text redacted.
   * Safe to log or return over the wire.
   *
   * @returns {TapinErrorJSON}
   */
  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: redactText(this.message),
    };
  }
}

/** Invalid, unknown or contradictory configuration. */
export class ConfigError extends TapinError {
  /**
   * @param {string} message
   * @param {TapinErrorOptions} [options]
   */
  constructor(message, options = {}) {
    super(message, options);
    this.name = "ConfigError";
    this.code = "CONFIG_ERROR";
  }
}

/** Authentication or authorization failure. */
export class AuthError extends TapinError {
  /**
   * @param {string} message
   * @param {TapinErrorOptions} [options]
   */
  constructor(message, options = {}) {
    super(message, options);
    this.name = "AuthError";
    this.code = "AUTH_ERROR";
  }
}

/** A resource is locked until the owner unlocks it. */
export class LockedError extends TapinError {
  /**
   * @param {string} message
   * @param {TapinErrorOptions} [options]
   */
  constructor(message, options = {}) {
    super(message, options);
    this.name = "LockedError";
    this.code = "LOCKED";
  }
}

/** A browser navigation or request violated the guard policy. */
export class GuardError extends TapinError {
  /**
   * @param {string} message
   * @param {TapinErrorOptions} [options]
   */
  constructor(message, options = {}) {
    super(message, options);
    this.name = "GuardError";
    this.code = "GUARD_ERROR";
  }
}

/** Vault encryption, decryption or integrity failure. */
export class VaultError extends TapinError {
  /**
   * @param {string} message
   * @param {TapinErrorOptions} [options]
   */
  constructor(message, options = {}) {
    super(message, options);
    this.name = "VaultError";
    this.code = "VAULT_ERROR";
  }
}

/** Invalid command-line usage. */
export class UsageError extends TapinError {
  /**
   * @param {string} message
   * @param {TapinErrorOptions} [options]
   */
  constructor(message, options = {}) {
    super(message, options);
    this.name = "UsageError";
    this.code = "USAGE_ERROR";
  }
}

export { serializeError } from "./logger.mjs";
