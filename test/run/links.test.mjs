import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ConfigError } from "../../src/errors.mjs";
import {
  buildPairLink,
  pairLinkFilePath,
  removePairLinkFile,
  writePairLinkFile,
} from "../../src/run/links.mjs";
import { assertPrivateMode } from "../helpers/platform.mjs";

const KEY = "a".repeat(36);

test("buildPairLink: base + ?k= + optional #fragment", () => {
  assert.equal(
    buildPairLink({ baseUrl: "https://host.tail1234.ts.net:8445", pairKey: KEY }),
    `https://host.tail1234.ts.net:8445/?k=${KEY}`,
  );
  assert.equal(
    buildPairLink({ baseUrl: "http://127.0.0.1:9341", pairKey: KEY, fragment: "my-app_1" }),
    `http://127.0.0.1:9341/?k=${KEY}#my-app_1`,
  );
  // path and query of baseUrl are replaced, a trailing slash is fine
  assert.equal(
    buildPairLink({ baseUrl: "http://localhost:9341/old?x=1", pairKey: KEY }),
    `http://localhost:9341/?k=${KEY}`,
  );
  assert.equal(
    buildPairLink({ baseUrl: "http://127.0.0.1:9341/", pairKey: KEY }),
    `http://127.0.0.1:9341/?k=${KEY}`,
  );
});

test("buildPairLink rejects bad inputs with ConfigError", () => {
  assert.throws(() => buildPairLink({ baseUrl: "not a url", pairKey: KEY }), ConfigError);
  assert.throws(() => buildPairLink({ baseUrl: "ftp://h", pairKey: KEY }), /http\(s\)/);
  assert.throws(() => buildPairLink({ baseUrl: "http://h", pairKey: "zz" }), /hex/);
  assert.throws(() => buildPairLink({ baseUrl: "http://h", pairKey: "a".repeat(23) }), /hex/);
  assert.throws(
    () => buildPairLink({ baseUrl: "http://h", pairKey: KEY, fragment: "a b" }),
    /fragment/,
  );
  assert.throws(
    () => buildPairLink({ baseUrl: "http://h", pairKey: KEY, fragment: "x".repeat(65) }),
    /fragment/,
  );
  assert.throws(
    () => buildPairLink(/** @type {any} */ ({ baseUrl: "http://h", pairKey: KEY, fragment: 5 })),
    /fragment/,
  );
});

test("writePairLinkFile: 0600, atomic, replaces a stale file, returns the path", async () => {
  const runDir = await mkdtemp(path.join(os.tmpdir(), "tapin-links-"));
  const stale = pairLinkFilePath(runDir);
  await writeFile(stale, "stale\n", { mode: 0o644 });
  const link = buildPairLink({ baseUrl: "http://127.0.0.1:9341", pairKey: KEY, fragment: "f" });
  const file = await writePairLinkFile(runDir, link);
  assert.equal(file, stale);
  assert.equal(await readFile(file, "utf8"), `${link}\n`);
  assertPrivateMode(await stat(file), 0o600, "pair_link.txt");
  // atomic: no temp file left behind
  assert.deepEqual(await readdir(runDir), ["pair_link.txt"]);
  // replaces stale content again
  const link2 = buildPairLink({ baseUrl: "https://h:8445", pairKey: "b".repeat(36) });
  await writePairLinkFile(runDir, link2);
  assert.equal(await readFile(pairLinkFilePath(runDir), "utf8"), `${link2}\n`);
  assertPrivateMode(await stat(pairLinkFilePath(runDir)), 0o600, "pair_link.txt (rewritten)");
});

test("writePairLinkFile rejects empty/multi-line links", async () => {
  const runDir = await mkdtemp(path.join(os.tmpdir(), "tapin-links-"));
  await assert.rejects(() => writePairLinkFile(runDir, ""), ConfigError);
  await assert.rejects(() => writePairLinkFile(runDir, "a\nb"), ConfigError);
});

test("removePairLinkFile removes the file and tolerates a missing one", async () => {
  const runDir = await mkdtemp(path.join(os.tmpdir(), "tapin-links-"));
  const file = await writePairLinkFile(
    runDir,
    buildPairLink({ baseUrl: "http://h", pairKey: KEY }),
  );
  assert.ok(await stat(file).then(() => true));
  await removePairLinkFile(runDir);
  await assert.rejects(() => stat(file));
  await removePairLinkFile(runDir); // no error
  assert.deepEqual(await readdir(runDir), []);
});
