/** Locale helpers for the camoufox engine. Kept out of camoufox.mjs to stay inside the 400-line limit. */

/**
 * `camoufox-js` picks a locale's languages with a statistical selector whose CLDR XML is read
 * ASYNCHRONOUSLY in the module constructor. For a bare two-letter locale (`"en"`, the config
 * default) it takes that path, reads `root.territoryInfo` before the parse finished, and throws
 * `TypeError: Cannot read properties of undefined (reading 'territoryInfo')` — which failed every
 * unlock at browser launch (three of those burn a pairing as a lockout). A language-and-region
 * locale takes camoufox's other branch and never touches the selector, so qualify a bare language
 * with the region CLDR itself would pick (`en` -> `en-US`, `he` -> `he-IL`).
 *
 * @param {string} locale
 * @returns {string}
 */
export function qualifyLocale(locale) {
  if (!/^[a-z]{2}$/.test(locale)) return locale;
  try {
    const region = new Intl.Locale(locale).maximize().region;
    if (region) return `${locale}-${region}`;
  } catch {
    // fall through: an unexpandable tag is better left alone than silently mangled
  }
  return locale;
}
