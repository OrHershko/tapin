import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DOC = path.join(ROOT, "docs", "threat-model.md");

/** One line per mitigation: code path + symbol, then test path + exact title. */
const EVIDENCE_RE = /^\s*Evidence: code `([^`]+)` `([^`]+)`; test `([^`]+)` "([^"]+)"\.$/;

const REQUIRED_HEADINGS = [
  "## 1. Scope and assumptions",
  "## 2. Assets",
  "## 3. Actors",
  "## 4. Trust boundaries",
  "## 5. Pairing link",
  "## 6. Phone session",
  "## 7. Roles and agent locking",
  "## 8. Navigation guard",
  "## 9. Vault crypto and lockout",
  "## 10. Passkey wrap",
  "## 11. Capture and log hygiene",
  "## 12. Supervisor lifecycle",
  "## 13. Remote exposure",
  "## 14. Known limits",
  "## 15. Not in v0.1",
  "## 16. Invariants I1-I10",
];

/**
 * @param {string} doc
 * @returns {string[]}
 */
function evidenceLines(doc) {
  return doc
    .split("\n")
    .filter((line) => /^\s*Evidence:/.test(line))
    .map((line) => line.trim());
}

/**
 * Structural check for the flowchart subset used in the trust-boundary diagram. This is not the
 * official Mermaid parser; it rejects the syntax mistakes that break the render (unbalanced
 * subgraphs, unknown statement shapes, unquoted labels).
 *
 * @param {string} doc
 * @returns {void}
 */
function assertMermaidFlowchart(doc) {
  const block = /```mermaid\n([\s\S]*?)```/.exec(doc);
  assert.ok(block, "the document has a mermaid fenced block");
  const lines = /** @type {string} */ (block[1])
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  assert.ok(lines.length > 5, "the diagram has content");
  assert.match(lines[0], /^flowchart (LR|RL|TD|TB|BT)$/);

  const subgraph = /^subgraph [A-Za-z][\w-]*\["[^"]*"\]$/;
  const node = /^[A-Za-z][\w-]*\[(?:"[^"]*"|\((?:"[^"]*")\))\]$/;
  const edge =
    /^[A-Za-z][\w-]*(?:\[[^\]]*\])?\s*(?:-->|-\.->)\s*(?:\|"[^"]*"\|\s*)?[A-Za-z][\w-]*(?:\[[^\]]*\])?$/;
  let depth = 0;
  for (const line of lines.slice(1)) {
    if (line === "end") {
      depth -= 1;
      assert.ok(depth >= 0, "no unmatched end");
      continue;
    }
    if (subgraph.test(line)) {
      depth += 1;
      continue;
    }
    assert.ok(node.test(line) || edge.test(line), `unsupported mermaid statement: ${line}`);
  }
  assert.equal(depth, 0, "every subgraph has an end");
}

test("every Evidence line resolves to a real code symbol and test title", () => {
  const doc = fs.readFileSync(DOC, "utf8");
  const lines = evidenceLines(doc);
  assert.ok(lines.length >= 30, `expected at least 30 Evidence lines, found ${lines.length}`);

  /** @type {string[]} */
  const broken = [];
  for (const line of lines) {
    const match = EVIDENCE_RE.exec(line);
    if (!match) {
      broken.push(`malformed Evidence line: ${line}`);
      continue;
    }
    const [, codeFile, symbol, testFile, title] = match;
    if (!codeFile.startsWith("src/") || codeFile.includes("..")) {
      broken.push(`code path is not under src/: ${codeFile}`);
      continue;
    }
    if (!testFile.startsWith("test/") || testFile.includes("..")) {
      broken.push(`test path is not under test/: ${testFile}`);
      continue;
    }
    const codePath = path.join(ROOT, codeFile);
    const testPath = path.join(ROOT, testFile);
    if (!fs.existsSync(codePath)) {
      broken.push(`missing code file: ${codeFile}`);
      continue;
    }
    if (!fs.existsSync(testPath)) {
      broken.push(`missing test file: ${testFile}`);
      continue;
    }
    if (!fs.readFileSync(codePath, "utf8").includes(symbol)) {
      broken.push(`symbol "${symbol}" not found in ${codeFile}`);
    }
    if (!fs.readFileSync(testPath, "utf8").includes(title)) {
      broken.push(`test title not found in ${testFile}: ${title}`);
    }
  }
  assert.deepEqual(broken, [], `broken Evidence lines:\n${broken.join("\n")}`);
});

test("the document has no retired-source references or line-number citations", () => {
  const doc = fs.readFileSync(DOC, "utf8");
  // Assembled at runtime so this guard does not itself match the repository-wide search for the
  // retired source name.
  const retiredSource = ["le", "gacy"].join("");
  assert.equal(new RegExp(retiredSource, "i").test(doc), false, "the retired source is not named");
  assert.equal(/claimed in author notes/i.test(doc), false);
  assert.equal(/\b[\w./-]+\.mjs:\d+/.test(doc), false, "no file:line citations");
});

test("the trust-boundary diagram is a structurally valid flowchart", () => {
  // A CRLF checkout (git autocrlf) must parse exactly like the LF one.
  assertMermaidFlowchart(fs.readFileSync(DOC, "utf8").replaceAll("\r\n", "\n"));
});

test("the required sections and the I1-I10 verdict table are present", () => {
  const doc = fs.readFileSync(DOC, "utf8");
  for (const heading of REQUIRED_HEADINGS) {
    assert.ok(doc.includes(heading), `missing heading: ${heading}`);
  }
  for (let i = 1; i <= 10; i += 1) {
    const row = new RegExp(`^\\| I${i}\\s*\\|`, "m").exec(doc);
    assert.ok(row, `missing invariant row I${i}`);
    const rowText = doc.slice(/** @type {RegExpExecArray} */ (row).index);
    const rowEnd = rowText.indexOf("\n");
    const cells = rowText.slice(0, rowEnd === -1 ? undefined : rowEnd);
    assert.match(cells, /(VERIFIED|GAP)/, `I${i} has a verdict`);
  }
});
