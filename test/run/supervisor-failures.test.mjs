import assert from "node:assert/strict";
import test from "node:test";

import { readFile } from "node:fs/promises";
import path from "node:path";

import { ConfigError, TapinError } from "../../src/errors.mjs";
import {
  GATE_STUB,
  REAL_UI,
  UI_FAKE,
  anyContains,
  dirEmpty,
  makeHarness,
} from "./supervisor-harness.mjs";

/** @param {import("./supervisor-harness.mjs").Harness} h @returns {Promise<void>} */
async function waitReady(h) {
  assert.ok(
    await h.waitFor(() => h.printed.some((l) => l.startsWith("READY pair_link_file="))),
    `READY line not printed; logs=${h.logs.join(" | ")}`,
  );
}

test("gate dies after ready -> code 1, reason names the child, run dir emptied", async (t) => {
  const h = await makeHarness(t, { gateArgs: ["--die-after=400"] });
  const res = await h.result;
  assert.equal(res.code, 1);
  assert.match(res.reason, /gate exited code=1/);
  assert.ok(await dirEmpty(h.runDir));
});

test("ui dies after ready -> code 1, reason names ui, run dir emptied", async (t) => {
  const h = await makeHarness(t, { uiArgs: ["--die-after=400"] });
  const res = await h.result;
  assert.equal(res.code, 1);
  assert.match(res.reason, /ui exited code=1/);
  assert.ok(await dirEmpty(h.runDir));
});

test("a child stdout line over the 1 MiB cap fails the stack with STACK_BOOT_FAILED", async (t) => {
  const started = Date.now();
  const h = await makeHarness(t, {
    gateArgs: ["--stdout-flood=2097152"],
    readyTimeoutMs: 3000,
  });
  const res = await h.result;
  assert.equal(res.code, 1);
  assert.ok(res.error instanceof TapinError);
  assert.equal(res.error.code, "STACK_BOOT_FAILED");
  assert.match(res.error.message, /1048576-byte cap/);
  assert.ok(Date.now() - started < 2500, "the cap abort must not wait for the ready timeout");
  assert.ok(await dirEmpty(h.runDir));
});

test("ready timeout -> precise error naming the child, redacted stderr tail, cleanup", async (t) => {
  const h = await makeHarness(t, { gateArgs: ["--silent"], readyTimeoutMs: 300 });
  const res = await h.result;
  assert.equal(res.code, 1);
  assert.ok(res.error !== undefined);
  assert.match(res.error.message, /child "gate" did not report \{"event":"ready"\} within 300 ms/);
  assert.ok(await dirEmpty(h.runDir));
  assert.equal(h.printed.length, 0);
});

test("ready timeout error redacts the child's stderr tail (no long hex leaks)", async (t) => {
  const noisy = "ab".repeat(24); // 48 hex chars on the fake gate's stderr
  const h = await makeHarness(t, {
    gateArgs: ["--silent", `--noisy-stderr=${noisy}`],
    // Generous budget: this test is about redaction, and the child's stderr chunk must have
    // been read before the timeout fires (1000 ms races pipe delivery on a loaded Windows box).
    readyTimeoutMs: 2000,
  });
  const res = await h.result;
  assert.equal(res.code, 1);
  assert.ok(res.error !== undefined);
  assert.ok(res.error.message.includes("[redacted]"), res.error.message);
  assert.ok(!res.error.message.includes(noisy), "the raw hex must not appear in the error");
  assert.ok(!anyContains(h.logs, noisy), "the raw hex must not appear in logs either");
  assert.ok(await dirEmpty(h.runDir));
});

test("invalid boot (child exit 2) -> error carries exit code 2, cleanup", async (t) => {
  const h = await makeHarness(t, { gateArgs: ["--reject-boot"] });
  const res = await h.result;
  assert.equal(res.code, 1);
  assert.ok(res.error !== undefined);
  assert.match(res.error.message, /child "gate" failed before ready \(exited code=2/);
  assert.match(res.error.message, /stderr tail: .*reject-boot/);
  assert.ok(await dirEmpty(h.runDir));
});

test("tailscale probe failure -> code 1, serve off still runs, cleanup", async (t) => {
  const h = await makeHarness(t, {
    config: { remote: { mode: "tailscale-serve", servePort: 8445 } },
    execResult: (bin, args) =>
      args[0] === "status"
        ? {
            stdout: JSON.stringify({
              BackendState: "Running",
              CertDomains: ["tail1234.ts.net"],
              Self: { Online: true, DNSName: "fakehost.tail1234.ts.net." },
            }),
            status: 0,
          }
        : { stdout: "", status: 0 },
    fetch: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  const res = await h.result;
  assert.equal(res.code, 1);
  assert.ok(res.error !== undefined);
  assert.match(res.error.message, /tailscale serve probe failed/);
  assert.ok(
    h.execCalls.some((c) => c.args.join(" ") === "serve --https=8445 off"),
    "serve off must run",
  );
  assert.ok(await dirEmpty(h.runDir));
  assert.equal(h.printed.filter((l) => l.startsWith("READY")).length, 0);
});

test("tailscale not running -> ConfigError before any child is spawned", async (t) => {
  const h = await makeHarness(t, {
    config: { remote: { mode: "tailscale-serve", servePort: 8445 } },
    execResult: () => ({
      stdout: JSON.stringify({ BackendState: "NeedsLogin", Self: { Online: false } }),
      status: 0,
    }),
  });
  await assert.rejects(
    h.result,
    (err) =>
      err instanceof ConfigError && /not running \(BackendState=NeedsLogin\)/.test(err.message),
  );
  assert.equal(h.spawnCalls.length, 0);
});

test("double SIGTERM coalesces into one stop; READY printed exactly once", async (t) => {
  const h = await makeHarness(t, { uiArgs: ["--pair-after=60"] });
  await waitReady(h);
  h.sup.signal("SIGTERM");
  h.sup.signal("SIGTERM");
  h.sup.signal("SIGINT");
  const res = await h.result;
  assert.equal(res.code, 0);
  assert.equal(h.printed.filter((l) => l.startsWith("READY")).length, 1);
  const stopping = h.logs.filter((l) => l.includes('"msg":"stopping"'));
  const stopped = h.logs.filter((l) => l.includes('"msg":"stopped"'));
  assert.equal(stopping.length, 1, "stop-all must run exactly once");
  assert.equal(stopped.length, 1);
  assert.ok(await dirEmpty(h.runDir));
});

test("pair-window expiry with nobody paired -> self-stop code 0, cleanup", async (t) => {
  const h = await makeHarness(t, { pairWindowMs: 250 }); // ui never emits paired
  await waitReady(h);
  const res = await h.result;
  assert.equal(res.code, 0);
  assert.match(res.reason, /pair window expired with no pairing/);
  assert.ok(await dirEmpty(h.runDir));
});

test("a pairing within the window keeps the stack alive (no self-stop)", async (t) => {
  const h = await makeHarness(t, { uiArgs: ["--pair-after=60"], pairWindowMs: 2500 });
  await waitReady(h);
  assert.ok(
    await h.waitFor(() => h.logs.some((l) => l.includes('"msg":"paired event"'))),
    "paired event must be seen",
  );
  await new Promise((r) => setTimeout(r, 3000)); // past the window; must NOT have self-stopped
  assert.ok(!(await dirEmpty(h.runDir)), "stack must still be running after a pairing");
  assert.ok(!h.logs.some((l) => l.includes("pair window expired")));
  h.sup.signal("SIGHUP");
  const res = await h.result;
  assert.equal(res.code, 0);
  assert.match(res.reason, /signal SIGHUP/);
  assert.ok(await dirEmpty(h.runDir));
});

test("the REAL ui child emits paired and keeps a 1.5 s window stack alive", async (t) => {
  const h = await makeHarness(t, {
    gateMain: GATE_STUB,
    uiMain: REAL_UI,
    // Port 0: other test files run in parallel; a fixed 9341 can be taken (EADDRINUSE).
    // The bare hosts keep the Host allow-list matching the ephemeral port.
    config: { ui: { port: 0, hosts: ["127.0.0.1", "localhost"] } },
    pairWindowMs: 1500,
  });
  await waitReady(h);
  const readyLine = h.printed.find((l) => l.startsWith("READY pair_link_file="));
  assert.ok(readyLine !== undefined);
  const link = await readFile(readyLine.slice("READY pair_link_file=".length), "utf8");
  const url = new URL(link.trim());
  await new Promise((r) => setTimeout(r, 300)); // pair late enough to exercise the event
  const response = await fetch(url, { redirect: "manual" });
  assert.equal(response.status, 302, "the real UI must pair against the stub gate");
  assert.ok(
    await h.waitFor(() => h.logs.some((l) => l.includes('"msg":"paired event"')), 2000),
    "the real UI must emit the paired event",
  );
  await new Promise((r) => setTimeout(r, 3000)); // well past the 1.5 s window
  assert.ok(!(await dirEmpty(h.runDir)), "a paired stack must not self-stop");
  assert.ok(!h.logs.some((l) => l.includes("pair window expired")));
  h.sup.signal("SIGTERM");
  const res = await h.result;
  assert.equal(res.code, 0);
  assert.match(res.reason, /signal SIGTERM/);
  assert.ok(await dirEmpty(h.runDir));
});

test("F4: the gate gets its full 5 s vault save before the supervisor exits (10 s ceiling)", async (t) => {
  const previous = process.env.FAKE_VAULT_SAVE_MS;
  process.env.FAKE_VAULT_SAVE_MS = "5000";
  t.after(() => {
    if (previous === undefined) delete process.env.FAKE_VAULT_SAVE_MS;
    else process.env.FAKE_VAULT_SAVE_MS = previous;
  });
  const h = await makeHarness(t, {
    gateMain: GATE_STUB,
    uiMain: UI_FAKE,
    shutdownWaitMs: 9000,
  });
  await waitReady(h);
  const started = Date.now();
  h.sup.signal("SIGTERM");
  const res = await h.result;
  const elapsed = Date.now() - started;

  assert.equal(res.code, 0, `logs=${h.logs.join(" | ")}`);
  // The stub writes the marker only after the 5 s "save"; a supervisor that ends stdin first
  // (the old order) kills it at ~20 ms and the marker never appears.
  const marker = JSON.parse(await readFile(path.join(h.stateDir, "vault-saved.json"), "utf8"));
  assert.equal(marker.saveMs, 5000, "the slow vault save completed before the supervisor exited");
  assert.ok(marker.savedAt <= Date.now(), "the save finished before the supervisor result");
  assert.ok(elapsed >= 5000, `the supervisor must wait for the save (elapsed ${elapsed} ms)`);
  assert.ok(
    elapsed < 9000,
    `the supervisor must finish within its ceiling (elapsed ${elapsed} ms)`,
  );
  assert.ok(await dirEmpty(h.runDir), "the run dir is empty after the stop");
});
