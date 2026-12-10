import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  BEGIN_MARKER,
  END_MARKER,
  generateRouteTable,
  replaceRouteTable,
  writeRouteTable,
} from "../../scripts/gen-route-table.mjs";

const DOC = new URL("../../docs/gate.md", import.meta.url);

test("the committed route table equals the table generated from ROUTES", () => {
  const markdown = fs.readFileSync(DOC, "utf8");
  const table = generateRouteTable();
  const begin = markdown.indexOf(BEGIN_MARKER);
  const end = markdown.indexOf(END_MARKER);
  assert.notEqual(begin, -1, "BEGIN marker present");
  assert.notEqual(end, -1, "END marker present");
  const committed = markdown.slice(begin + BEGIN_MARKER.length, end).trim();
  assert.equal(committed, table);
  assert.equal(replaceRouteTable(markdown), markdown, "the document is up to date");
});

test("the generator reports no change on the committed document", (t) => {
  const file = fileURLToPath(new URL("../../docs/gate.md", import.meta.url));
  const before = fs.readFileSync(file, "utf8");
  const changed = writeRouteTable(file);
  t.after(() => fs.writeFileSync(file, before));
  assert.equal(changed, false);
});

test("missing markers are a hard error, not a silent append", () => {
  assert.throws(() => replaceRouteTable("# no markers here"), /markers/);
  assert.throws(() => replaceRouteTable(`${END_MARKER}\n${BEGIN_MARKER}`), /markers/);
});
