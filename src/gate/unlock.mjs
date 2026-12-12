/**
 * The unlock flow: decrypt, select, launch, restore, commit (PLAN §4/I5, §5.5 §2.23).
 *
 * Purpose: one place for the delicate unlock sequence. The gate
 * derives the key for `unlock`, or uses the 32-byte forwarded key for `unlock-vaultkey`.
 *
 * Invariants this module protects:
 * - every failure is the same boolean `false` (the route answers `403 {"error":"no"}`);
 * - the vault must exist: a missing `profile.vault` never silently re-keys;
 * - only the selected sites' families are restored into the browser; the full decrypted
 *   profile is kept as `baseState` so save can merge unselected sites back;
 * - a pairing or shutdown during launch aborts the unlock and closes the browser;
 * - every key buffer created here is either committed to the state (and zeroed at shutdown)
 *   or zero-filled on the failure path.
 */

import fs from "node:fs";

import { serializeError } from "../errors.mjs";
import {
  PROFILE_SITE_TAG,
  decryptVaultWithKey,
  decryptVaultWithRawKey,
  parseSites,
  validFingerprint,
} from "../vault/index.mjs";
import { createGuardPolicy, evaluateNavigation } from "./guard.mjs";
import { markUnlocked, setSelection } from "./state.mjs";

/**
 * @typedef {import("./state.mjs").GateState} GateState
 * @typedef {import("./boot.mjs").GateBoot} GateBoot
 * @typedef {import("../sites/registry.mjs").Registry} Registry
 * @typedef {import("./engine/types.mjs").Engine} Engine
 * @typedef {import("./engine/types.mjs").Session} Session
 * @typedef {import("../logger.mjs").Logger} Logger
 * @typedef {import("./guard.mjs").GuardPolicy} GuardPolicy
 * @typedef {import("../vault/profile.mjs").StoredCookie} StoredCookie
 * @typedef {import("../vault/profile.mjs").StoredOrigin} StoredOrigin
 * @typedef {import("../vault/profile.mjs").Fingerprint} VaultFingerprint
 */

/**
 * @typedef {object} OpenedVault
 * @property {unknown} obj
 * @property {Buffer} salt
 * @property {Buffer | null} rawKey
 * @property {Buffer | null} derivedKey
 */

/**
 * @typedef {object} UnlockPlan
 * @property {string[]} sites
 * @property {Record<string, unknown>} profile
 * @property {VaultFingerprint | undefined} storedFingerprint
 * @property {{ cookies: StoredCookie[], origins: StoredOrigin[] }} storage
 * @property {GuardPolicy} policy
 * @property {number} gen0
 */

/**
 * @typedef {object} UnlockOptions
 * @property {GateState} state
 * @property {GateBoot} boot
 * @property {Registry} registry
 * @property {Engine} engine
 * @property {Logger} logger
 * @property {() => number} now
 * @property {string} vaultFile
 * @property {(input: { policy: GuardPolicy, session: Session, sites: string[] }) => void} onUnlocked
 * @property {() => void} startUnlockWindow
 */

/**
 * @param {unknown} value
 * @returns {Record<string, unknown> | null}
 */
function recordOf(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return /** @type {Record<string, unknown>} */ (value);
}

/**
 * @param {unknown} value
 * @returns {unknown[]}
 */
function arrayOf(value) {
  return Array.isArray(value) ? value : [];
}

/**
 * Open the profile vault for one unlock attempt. Every failure returns null and zeroes any
 * key this helper created.
 *
 * @param {Buffer} blob
 * @param {Record<string, unknown>} body
 * @param {"passphrase" | "vaultkey"} kind
 * @returns {OpenedVault | null}
 */
function openVault(blob, body, kind) {
  if (kind === "vaultkey") {
    if (typeof body.vaultKey !== "string") return null;
    const key = Buffer.from(body.vaultKey, "base64");
    if (key.length !== 32) {
      key.fill(0);
      return null;
    }
    try {
      const opened = decryptVaultWithRawKey(blob, key, PROFILE_SITE_TAG);
      return { obj: opened.obj, salt: opened.salt, rawKey: key, derivedKey: null };
    } catch {
      key.fill(0);
      return null;
    }
  }
  const passphrase = body.passphrase;
  if (typeof passphrase !== "string" || passphrase.length < 12 || passphrase.length > 256) {
    return null;
  }
  try {
    const opened = decryptVaultWithKey(blob, passphrase, PROFILE_SITE_TAG);
    return { obj: opened.obj, salt: opened.salt, rawKey: null, derivedKey: opened.key };
  } catch {
    return null; // decryptVaultWithKey already zeroed any partial key
  }
}

/**
 * Keep only the selected site families for the browser restore.
 *
 * @param {unknown} payload
 * @param {Registry} registry
 * @param {readonly string[]} sites
 * @returns {{ cookies: StoredCookie[], origins: StoredOrigin[] }}
 */
function filterStorage(payload, registry, sites) {
  const selected = new Set(sites);
  const profile = recordOf(payload) ?? {};
  const cookies = arrayOf(profile.cookies).filter((cookie) => {
    const entry = recordOf(cookie);
    return (
      entry !== null &&
      typeof entry.name === "string" &&
      selected.has(registry.siteOfCookieDomain(entry.domain) ?? "")
    );
  });
  const origins = arrayOf(profile.origins)
    .filter((origin) => {
      const entry = recordOf(origin);
      return entry !== null && selected.has(registry.siteOfOrigin(entry.origin) ?? "");
    })
    .map((origin) => {
      const entry = /** @type {Record<string, unknown>} */ (origin);
      const storage = arrayOf(entry.localStorage).filter((item) => {
        const itemRecord = recordOf(item);
        return (
          itemRecord !== null &&
          typeof itemRecord.name === "string" &&
          typeof itemRecord.value === "string"
        );
      });
      return { ...entry, localStorage: storage };
    });
  return {
    cookies: /** @type {StoredCookie[]} */ (cookies),
    origins: /** @type {StoredOrigin[]} */ (origins),
  };
}

/**
 * @param {readonly RegExp[]} list
 * @returns {RegExp[]} Mutable copies: the guard resets `lastIndex`, and registry regexes are frozen.
 */
function cloneRegexes(list) {
  return list.map((regex) => new RegExp(regex.source, regex.flags));
}

/**
 * @param {UnlockOptions} options
 * @param {string[]} sites
 * @param {OpenedVault} opened
 * @returns {UnlockPlan}
 */
function planUnlock(options, sites, opened) {
  const profile = recordOf(opened.obj) ?? {};
  return {
    sites,
    profile,
    storedFingerprint: validFingerprint(profile.fingerprint)
      ? /** @type {VaultFingerprint} */ (profile.fingerprint)
      : undefined,
    storage: filterStorage(opened.obj, options.registry, sites),
    policy: createGuardPolicy({
      hostRegexes: cloneRegexes(options.registry.hostRegexes(sites)),
      ssoHosts: cloneRegexes(options.registry.ssoHosts(sites)),
      allowedFamily: cloneRegexes(Object.values(options.registry.familyRegexes(sites)).flat()),
    }),
    gen0: options.state.pairGen,
  };
}

/**
 * @param {UnlockOptions} options
 * @param {UnlockPlan} plan
 * @returns {Promise<Session | null>}
 */
async function launchSession(options, plan) {
  setSelection(options.state, plan.sites);
  try {
    return await options.engine.launch({
      guard: plan.policy,
      storageState: /** @type {import("./engine/types.mjs").StorageState} */ (
        /** @type {unknown} */ (plan.storage)
      ),
      fingerprint: plan.storedFingerprint,
      locale: options.boot.config.locale,
    });
  } catch (error) {
    options.logger.warn("browser launch failed", { error: serializeError(error) });
    return null;
  }
}

/**
 * @param {UnlockOptions} options
 * @param {UnlockPlan} plan
 * @param {Session} session
 * @param {OpenedVault} opened
 * @returns {boolean}
 */
function commit(options, plan, session, opened) {
  if (
    options.state.pairGen !== plan.gen0 ||
    options.state.phase !== "locked" ||
    options.state.closing
  ) {
    return false;
  }
  const key = opened.rawKey ?? opened.derivedKey;
  if (!key) return false;
  const sessionFingerprint = validFingerprint(session.fingerprint)
    ? /** @type {VaultFingerprint} */ (session.fingerprint)
    : undefined;
  options.onUnlocked({ policy: plan.policy, session, sites: plan.sites });
  markUnlocked(options.state, {
    session,
    vaultKey: key,
    vaultSalt: opened.salt,
    baseState: {
      cookies: /** @type {StoredCookie[]} */ (arrayOf(plan.profile.cookies)),
      origins: /** @type {StoredOrigin[]} */ (arrayOf(plan.profile.origins)),
      fingerprint: plan.storedFingerprint,
    },
    fingerprint: /** @type {import("./engine/types.mjs").Fingerprint | null} */ (
      sessionFingerprint ?? plan.storedFingerprint ?? null
    ),
    selected: plan.sites,
    restored: plan.storage.cookies.length,
    expiresAt: options.now() + options.boot.config.unlockMin * 60 * 1000,
  });
  options.startUnlockWindow();
  options.logger.info("unlocked", {
    cookies: plan.storage.cookies.length,
    sites: plan.sites.length,
  });
  return true;
}

/**
 * @param {Session | null} session
 * @param {Logger} logger
 * @returns {Promise<void>}
 */
async function closeFailedSession(session, logger) {
  if (!session) return;
  try {
    await session.close();
  } catch (error) {
    logger.debug("browser close after failed unlock failed", { error: serializeError(error) });
  }
}

/**
 * @param {Session} session
 * @param {GuardPolicy} policy
 * @param {Logger} logger
 * @param {string} url
 * @returns {Promise<void>}
 */
async function navigateLanding(session, policy, logger, url) {
  try {
    if (!evaluateNavigation(policy, { url, isMainFrame: true }).allow) {
      logger.warn("landing page blocked by the active policy");
      return;
    }
    await session.goto(url);
    logger.info("first page loaded");
  } catch (error) {
    logger.warn("first page failed", { error: serializeError(error) });
  }
}

/**
 * @param {GateState} state
 * @returns {boolean}
 */
function canStart(state) {
  return state.phase === "locked" && !state.unlocking && !state.closing;
}

/**
 * @param {string} file
 * @returns {Buffer | null}
 */
function readVaultBlob(file) {
  try {
    return fs.existsSync(file) ? fs.readFileSync(file) : null;
  } catch {
    return null; // unreadable vault: the generic refusal, never a crash
  }
}

/** @param {OpenedVault | null} opened @returns {void} */
function zeroOpened(opened) {
  if (!opened) return;
  if (opened.derivedKey) opened.derivedKey.fill(0);
  if (opened.rawKey) opened.rawKey.fill(0);
}

/**
 * @param {GateBoot} boot
 * @param {readonly string[]} sites
 * @returns {string}
 */
function landingSite(boot, sites) {
  return sites.includes(boot.startSite) ? boot.startSite : sites[0];
}

/**
 * @param {UnlockOptions} options
 * @returns {(body: Record<string, unknown>, kind: "passphrase" | "vaultkey") => Promise<boolean>}
 */
export function createUnlocker(options) {
  const { state, logger } = options;
  return async function unlock(body, kind) {
    if (!canStart(state)) return false;
    state.unlocking = true;
    /** @type {OpenedVault | null} */
    let opened = null;
    /** @type {Session | null} */
    let session = null;
    let committed = false;
    try {
      const sites = parseSites(body.sites, options.boot.sites);
      if (!sites) return false;
      const blob = readVaultBlob(options.vaultFile);
      if (!blob) return false;
      opened = openVault(blob, body, kind);
      body.passphrase = null; // drop the request's secret references as soon as they were used
      body.vaultKey = null;
      if (!opened) return false;
      const plan = planUnlock(options, sites, opened);
      session = await launchSession(options, plan);
      if (!session || !commit(options, plan, session, opened)) return false;
      committed = true;
      // Not awaited: the landing page goes over the real network and can take longer than the gate's
      // 10 s socket idle timeout, which reset this very request (the UI then reported "refused" for an
      // unlock that had succeeded). The unlock is already committed; navigateLanding catches its own errors.
      void navigateLanding(
        session,
        plan.policy,
        logger,
        options.registry.loginUrl(landingSite(options.boot, sites)),
      );
      return true;
    } catch (error) {
      logger.warn("unlock failed", { error: serializeError(error) });
      return false;
    } finally {
      state.unlocking = false;
      if (!committed) {
        setSelection(state, []);
        await closeFailedSession(session, logger);
        zeroOpened(opened);
      }
    }
  };
}
