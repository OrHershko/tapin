import assert from "node:assert/strict";
import test from "node:test";

import { PASSPHRASE, TOKENS, call, startTestGate } from "./support.mjs";

// A real unlock (browser launch + the site's login page over a slow network) runs far longer than the
// gate's 10 s socket idle timeout. The unlock request used to wait for the landing page, so the gate
// reset the socket, the UI saw "gate request failed" and told the owner "refused" — counting a failed
// unlock — although the gate had unlocked. The landing page must load AFTER the unlock is answered.
test("unlock is answered before the landing page has loaded", async (t) => {
  const { gate, engine } = await startTestGate(t);
  /** @type {() => void} */
  let release = () => {};
  const launch = engine.launch.bind(engine);
  engine.launch = async (options) => {
    const session = await launch(options);
    const goto = session.goto.bind(session);
    session.goto = (url) =>
      new Promise((resolve, reject) => {
        release = () => goto(url).then(resolve, reject);
      });
    return session;
  };

  const pair = await call(gate.port, TOKENS.phoneToken, "pair", { body: {} });
  assert.equal(pair.status, 200);
  const outcome = await Promise.race([
    call(gate.port, TOKENS.phoneToken, "unlock", { body: { passphrase: PASSPHRASE } }),
    new Promise((resolve) => setTimeout(() => resolve("hung"), 3000)),
  ]);
  release();
  assert.notEqual(outcome, "hung", "unlock must not wait for the landing page");
  assert.equal(/** @type {{ status: number }} */ (outcome).status, 200);

  const status = await call(gate.port, TOKENS.phoneToken, "status");
  assert.equal(/** @type {Record<string, unknown>} */ (status.json()).state, "unlocked");
});
