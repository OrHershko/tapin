import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { spawnCli } from "../cli/cli-harness.mjs";

/** MCP input lines above this many bytes are rejected without parsing (R2-11). */
const MAX_MCP_LINE_BYTES = 8 * 1024 * 1024;

test("an MCP stdin line over the 8 MiB cap -> one clean -32600 error, exit 0", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "tapin-mcp-cap-"));
  const handle = spawnCli(["mcp", "--home", home]);
  t.after(() => handle.end());
  handle.write(`${"x".repeat(MAX_MCP_LINE_BYTES + 1)}\n`);
  handle.end();
  const { code } = await handle.exited;
  assert.equal(code, 0, handle.stderrText());
  assert.equal(handle.lines.length, 1, handle.stdoutText().slice(0, 200));
  const response = handle.lines[0];
  assert.equal(response.error.code, -32600);
  assert.match(response.error.message, /exceeds/);
  assert.match(response.error.message, /8388608/);
});
