import assert from "node:assert/strict";
import test from "node:test";

import {
  assertSecrets,
  isAgentToken,
  isHexSecret,
  isPairKey,
  isPhoneToken,
  mintSecrets,
} from "../../src/run/tokens.mjs";

test("mintSecrets: 18/24/18 bytes -> 36/48/36 hex, all distinct", () => {
  for (let i = 0; i < 50; i++) {
    const s = mintSecrets();
    assert.equal(s.agentToken.length, 36);
    assert.equal(s.phoneToken.length, 48);
    assert.equal(s.pairKey.length, 36);
    assert.match(s.agentToken, /^[0-9a-f]{36}$/);
    assert.match(s.phoneToken, /^[0-9a-f]{48}$/);
    assert.match(s.pairKey, /^[0-9a-f]{36}$/);
    assertSecrets(s);
    assert.notEqual(s.agentToken, s.pairKey);
    assert.notEqual(s.agentToken, s.phoneToken);
    assert.notEqual(s.phoneToken, s.pairKey);
  }
});

test("mintSecrets uses the injected rng (deterministic)", () => {
  let i = 0;
  const rng = (/** @type {number} */ n) => {
    const b = Buffer.alloc(n);
    b[0] = i++;
    return b;
  };
  const s = mintSecrets(rng);
  assert.equal(s.agentToken, "00" + "00".repeat(17));
  assert.equal(s.phoneToken, "01" + "00".repeat(23));
  assert.equal(s.pairKey, "02" + "00".repeat(17));
});

test("mintSecrets re-mints pairKey on collision with agentToken", () => {
  const x = Buffer.alloc(18, 0xaa);
  const y = Buffer.alloc(24, 0xbb);
  const z = Buffer.alloc(18, 0xcc);
  const queue = [x, y, x, z]; // pairKey first collides with agentToken, then differs
  const s = mintSecrets(() => queue.shift() ?? Buffer.alloc(18, 0xdd));
  assert.equal(s.agentToken, x.toString("hex"));
  assert.equal(s.phoneToken, y.toString("hex"));
  assert.equal(s.pairKey, z.toString("hex"));
  assertSecrets(s);
});

test("validators accept the minted shapes and reject everything else", () => {
  const s = mintSecrets();
  assert.ok(isAgentToken(s.agentToken));
  assert.ok(isPhoneToken(s.phoneToken));
  assert.ok(isPairKey(s.pairKey));
  assert.ok(isHexSecret(s.agentToken) && isHexSecret(s.phoneToken) && isHexSecret(s.pairKey));
  for (const bad of [
    "",
    "xyz",
    s.agentToken.toUpperCase(),
    "0".repeat(35),
    "0".repeat(37),
    36,
    null,
  ]) {
    assert.ok(!isAgentToken(bad), `agentToken validator must reject ${String(bad)}`);
    assert.ok(!isPairKey(bad), `pairKey validator must reject ${String(bad)}`);
  }
  assert.ok(!isPhoneToken(s.agentToken));
  assert.ok(!isPhoneToken("0".repeat(46)));
  assert.ok(isPhoneToken("0".repeat(48)));
  for (const bad of ["", "0".repeat(23), "0".repeat(65), "Z".repeat(24)]) {
    assert.ok(!isHexSecret(bad));
  }
  assert.ok(isHexSecret("0".repeat(24)) && isHexSecret("a".repeat(64)));
});

test("assertSecrets throws on duplicate or malformed values", () => {
  const s = mintSecrets();
  assert.throws(() => assertSecrets({ ...s, pairKey: s.agentToken }), /distinct/);
  assert.throws(() => assertSecrets({ ...s, agentToken: "short" }), /agentToken/);
  assert.throws(() => assertSecrets({ ...s, phoneToken: 5 }), /phoneToken/);
  assert.throws(() => assertSecrets(null), /object/);
  assert.throws(() => assertSecrets("x"), /object/);
});
