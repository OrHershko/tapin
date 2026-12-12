import assert from "node:assert/strict";
import test from "node:test";

import { qualifyLocale } from "../../src/gate/engine/camoufox.mjs";

// camoufox-js 0.14.0 reads a CLDR XML asynchronously in a module constructor; a bare two-letter locale
// (the config default "en") goes through that selector and throws before the browser starts. These
// cases pin the behaviour that keeps every launch on the branch that never touches it.
test("qualifyLocale turns a bare language into language-region", () => {
  assert.equal(qualifyLocale("en"), "en-US");
  assert.equal(qualifyLocale("he"), "he-IL");
  assert.equal(qualifyLocale("ja"), "ja-JP");
});

test("qualifyLocale leaves an already qualified locale alone", () => {
  assert.equal(qualifyLocale("en-US"), "en-US");
  assert.equal(qualifyLocale("pt-BR"), "pt-BR");
  assert.equal(qualifyLocale("en-GB"), "en-GB");
});

test("qualifyLocale never mangles input it does not understand", () => {
  assert.equal(qualifyLocale(""), "");
  assert.equal(qualifyLocale("EN"), "EN");
  assert.equal(qualifyLocale("english"), "english");
});
