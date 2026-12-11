/**
 * Minimal, dependency-free MCP server over stdio: newline-delimited JSON-RPC 2.0
 * (protocol.mjs) wired to the tapin tools (tools.mjs).
 *
 * Invariants (PLAN §3, §5.6, brief W2e):
 * - stdout carries protocol messages ONLY; all diagnostics go through the logger to stderr.
 * - Methods: initialize (version negotiation among 2025-06-18/2025-03-26/2024-11-05,
 *   capabilities {tools:{}}, serverInfo {name:"tapin", version}), notifications/initialized,
 *   ping, tools/list, tools/call. Tool failures are normal results with isError:true, never
 *   protocol errors; invalid tool arguments are -32602.
 * - stdin close ends the server cleanly (the returned promise resolves).
 * - The server holds no secrets: createStackContext reads `<home>/run/stack.json` per call
 *   and the agent token file is re-read on every request.
 */

import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import readline from "node:readline";

import { TapinError } from "../errors.mjs";
import { createLogger } from "../logger.mjs";
import { readStackFile, stackFilePath } from "../run/stack-file.mjs";
import { createAgentClient } from "./client.mjs";
import {
  createDispatcher,
  INVALID_PARAMS,
  INVALID_REQUEST,
  negotiateProtocolVersion,
  RpcError,
  validateArgs,
} from "./protocol.mjs";
import { findTool, listTools } from "./tools.mjs";

/**
 * @typedef {import("./tools.mjs").ToolContext} ToolContext
 * @typedef {import("./tools.mjs").ToolResult} ToolResult
 */

/**
 * @typedef {object} ServerInfo
 * @property {string} name
 * @property {string} version
 */

/**
 * @returns {string} The package version for serverInfo.
 */
function loadVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Build the tool context shared by the MCP server and the CLI commands: resolve the running
 * stack from `<home>/run/stack.json` on every getClient() call, then read the agent token
 * file fresh on every request. The token itself is never held here.
 *
 * @param {object} options
 * @param {string} options.home Tapin home directory.
 * @param {import("../logger.mjs").Logger} [options.logger]
 * @param {typeof fetch} [options.fetch]
 * @param {number} [options.timeoutMs]
 * @param {() => number} [options.now]
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @param {import("../run/stack-probe.mjs").ProbeDeps} [options.probeDeps] Probe injection (tests).
 * @returns {ToolContext}
 */
export function createStackContext({
  home,
  logger,
  fetch: fetchImpl,
  timeoutMs,
  now,
  sleep,
  probeDeps,
}) {
  const log = logger ?? createLogger({ level: "warn" });
  return {
    logger: log,
    now: now ?? Date.now,
    sleep: sleep ?? defaultSleep,
    getClient: async () => {
      const stack = await readStackFile(home, log, probeDeps);
      if (!stack) {
        throw new TapinError(`no running stack (missing or stale ${stackFilePath(home)})`, {
          code: "NO_STACK",
        });
      }
      if (stack.verified === false) {
        // The supervisor is alive but its status probe failed (F1). Still create the client:
        // the tool call maps the actual gate failure to its existing typed error.
        log.debug("stack is live but did not answer the status probe", { pid: stack.pid });
      }
      return createAgentClient({
        baseUrl: `http://127.0.0.1:${stack.agentPort}`,
        readToken: async () => (await readFile(stack.agentTokenFile, "utf8")).trim(),
        fetch: fetchImpl,
        timeoutMs,
      });
    },
  };
}

/** Maximum accepted MCP stdin line length (R2-11); longer lines answer -32600 unparsed. */
export const MAX_MCP_LINE_BYTES = 8 * 1024 * 1024;

/**
 * @param {unknown} params
 * @param {ServerInfo} serverInfo
 * @returns {Record<string, unknown>} The initialize result.
 */
function onInitialize(params, serverInfo) {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw new RpcError(INVALID_PARAMS, "initialize requires a params object");
  }
  const p = /** @type {Record<string, unknown>} */ (params);
  return {
    protocolVersion: negotiateProtocolVersion(
      /** @type {string | string[] | undefined} */ (p.protocolVersion),
    ),
    capabilities: { tools: {} },
    serverInfo,
  };
}

/**
 * @param {unknown} params
 * @param {ToolContext} context
 * @returns {Promise<ToolResult>}
 */
async function onToolsCall(params, context) {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw new RpcError(INVALID_PARAMS, "tools/call requires a params object");
  }
  const p = /** @type {Record<string, unknown>} */ (params);
  if (typeof p.name !== "string")
    throw new RpcError(INVALID_PARAMS, "tools/call requires params.name (string)");
  const tool = findTool(p.name);
  if (!tool) throw new RpcError(INVALID_PARAMS, `unknown tool: ${p.name}`);
  const args = p.arguments === undefined ? {} : p.arguments;
  const errors = validateArgs(tool.inputSchema, args);
  if (tool.validate) errors.push(...tool.validate(/** @type {Record<string, unknown>} */ (args)));
  if (errors.length > 0) throw new RpcError(INVALID_PARAMS, "invalid tool arguments", { errors });
  try {
    return await tool.run(/** @type {Record<string, unknown>} */ (args), context);
  } catch (err) {
    return {
      content: [
        { type: "text", text: `ERROR: ${err instanceof Error ? err.message : String(err)}` },
      ],
      isError: true,
    };
  }
}

/**
 * @param {object} options
 * @param {ToolContext} options.context
 * @param {import("../logger.mjs").Logger} options.logger
 * @param {ServerInfo} options.serverInfo
 * @returns {{ requestHandlers: Record<string, (params: unknown) => unknown>, notificationHandlers: Record<string, (params: unknown) => void> }}
 */
export function createMcpHandlers({ context, logger, serverInfo }) {
  /** @type {Record<string, (params: unknown) => unknown>} */
  const handlers = {
    initialize: (params) => onInitialize(params, serverInfo),
    ping: () => ({}),
    "tools/list": () => ({ tools: listTools() }),
    "tools/call": (params) => onToolsCall(params, context),
  };
  /** @type {Record<string, (params: unknown) => void>} */
  const notifications = {
    "notifications/initialized": () => {
      logger.debug("client initialized");
    },
  };
  return {
    requestHandlers: Object.assign(Object.create(null), handlers),
    notificationHandlers: Object.assign(Object.create(null), notifications),
  };
}

/**
 * @param {unknown} err
 * @returns {string}
 */
function errMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Run the MCP server on stdio-like streams until the input closes.
 *
 * @param {object} options
 * @param {NodeJS.ReadableStream} [options.input] Default process.stdin.
 * @param {{ write: (data: string) => void }} [options.output] Default process.stdout — protocol only.
 * @param {import("../logger.mjs").Logger} [options.logger] Diagnostics sink (stderr by default).
 * @param {ToolContext} options.context
 * @param {ServerInfo} [options.serverInfo]
 * @returns {Promise<void>} Resolves when the input stream has closed and all queued
 *   messages were answered.
 */
export function startMcpServer({
  input = process.stdin,
  output = process.stdout,
  logger,
  context,
  serverInfo,
}) {
  const log = logger ?? createLogger({ level: "warn" });
  const info = serverInfo ?? { name: "tapin", version: loadVersion() };
  const handleLine = createDispatcher({
    ...createMcpHandlers({ context, logger: log, serverInfo: info }),
    logger: log,
  });
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    let queue = Promise.resolve();
    rl.on("line", (line) => {
      if (Buffer.byteLength(line, "utf8") > MAX_MCP_LINE_BYTES) {
        const error = {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: INVALID_REQUEST,
            message: `Invalid request: line exceeds the ${MAX_MCP_LINE_BYTES}-byte cap`,
          },
        };
        queue = queue.then(() => {
          output.write(`${JSON.stringify(error)}\n`);
        });
        return;
      }
      const text = line.trim();
      if (!text) return;
      queue = queue
        .then(async () => {
          const response = await handleLine(text);
          if (response) output.write(`${JSON.stringify(response)}\n`);
        })
        .catch((err) => log.error("failed to dispatch a line", { reason: errMessage(err) }));
    });
    rl.on("close", () => {
      queue.then(
        () => resolve(),
        () => resolve(),
      );
    });
  });
}
