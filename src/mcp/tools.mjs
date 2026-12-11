/**
 * MCP tool registry for tapin (PLAN §5.6) plus the stack -> agent-client wiring.
 *
 * Invariants (PLAN §5.6, §3, brief W2e): exactly the tools of PLAN §5.6 with JSON Schema inputs
 * (`additionalProperties: false`); text <= 6000 (documented insert limit), url <= 2048. Locked
 * action tools answer `isError: false` with a `NEEDS_HUMAN:` text naming the human step;
 * status/close/wait are exempt on the wire (docs/api.md §1.1 gates 2/4). The server holds no
 * secrets: the client comes from `<home>/run/stack.json` and the token file is re-read per
 * request. `tapin_snapshot` returns an MCP image content block (base64 jpeg).
 *
 * The stack -> client wiring (createStackContext) lives in server.mjs and is shared with the CLI.
 */

import { LockedError, TapinError } from "../errors.mjs";

/** Documented insert limit (docs/api.md §2.29) applied to tapin_type text. */
export const MAX_TEXT_LENGTH = 6000;
/** URL length limit for tapin_navigate. */
export const MAX_URL_LENGTH = 2048;
/** Default wait timeout in seconds for tapin_wait_for_human / `tapin wait`. */
export const DEFAULT_TIMEOUT_SEC = 600;
/** Status polling interval while waiting for the human. */
export const POLL_MS = 1000;

/** Text every locked action tool returns (isError stays false: this is not a failure). */
export const NEEDS_HUMAN_TEXT =
  "NEEDS_HUMAN: unlock the vault on your phone and press Done, then call this tool again (state: locked)";

/**
 * @typedef {object} ToolResult
 * @property {Array<Record<string, unknown>>} content MCP content blocks.
 * @property {boolean} [isError]
 */

/**
 * @typedef {object} ToolContext
 * @property {() => Promise<import("./client.mjs").AgentClient>} getClient
 * @property {import("../logger.mjs").Logger} logger
 * @property {() => number} now Clock in ms (injectable for tests).
 * @property {(ms: number) => Promise<void>} sleep Injectable sleep (injectable for tests).
 */

/**
 * @typedef {object} ToolDef
 * @property {string} name
 * @property {string} description
 * @property {import("./protocol.mjs").JsonSchema} inputSchema
 * @property {(args: Record<string, unknown>) => string[]} [validate] Extra semantic checks (-> -32602).
 * @property {(args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>} run
 */

/**
 * @param {string} text
 * @param {boolean} [isError]
 * @returns {ToolResult}
 */
function textResult(text, isError = false) {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

/**
 * @returns {ToolResult} The needs-human answer for locked action tools.
 */
function needsHumanResult() {
  return textResult(NEEDS_HUMAN_TEXT);
}

/**
 * @param {unknown} err
 * @returns {ToolResult}
 */
function errorResult(err) {
  const code = err instanceof TapinError ? err.code : "INTERNAL";
  const message = err instanceof Error ? err.message : String(err);
  return textResult(`ERROR[${code}]: ${message}`, true);
}

/**
 * @param {unknown} err
 * @returns {ToolResult} Locked -> NEEDS_HUMAN (isError false), anything else -> isError true.
 */
function mapToolError(err) {
  if (err instanceof LockedError) return needsHumanResult();
  return errorResult(err);
}

/**
 * @param {ToolContext} ctx
 * @param {(client: import("./client.mjs").AgentClient) => Promise<ToolResult>} fn
 * @returns {Promise<ToolResult>}
 */
async function withClient(ctx, fn) {
  let client;
  try {
    client = await ctx.getClient();
  } catch (err) {
    return errorResult(err);
  }
  try {
    return await fn(client);
  } catch (err) {
    return mapToolError(err);
  }
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function stringify(value) {
  return JSON.stringify(value, null, 2);
}

/**
 * @param {{ ok: number, error?: string }} res
 * @returns {ToolResult}
 */
function actionResult(res) {
  if (res.ok === 0) return textResult(`ERROR[AGENT_ACTION]: ${res.error ?? "action failed"}`, true);
  return textResult(stringify(res));
}

/**
 * @param {string} value
 * @param {number} max
 * @param {string} what
 * @returns {ToolResult | null} An error result when over the limit, else null.
 */
function limitResult(value, max, what) {
  if (value.length <= max) return null;
  return textResult(`ERROR[INPUT_TOO_LONG]: ${what} must be at most ${max} characters`, true);
}

/**
 * @returns {import("./protocol.mjs").JsonSchema}
 */
function emptyArgs() {
  return { type: "object", properties: {}, additionalProperties: false };
}

/** Keys of the status response that are safe to print (docs/api.md §2.4 — no secrets). */
const PUBLIC_STATUS_KEYS = [
  "host",
  "title",
  "fp",
  "loggedIn",
  "captured",
  "taps",
  "state",
  "doneCount",
  "doneAt",
  "agent",
  "expiresAt",
  "vault",
  "sites",
];

/**
 * Whitelist projection of a status response (used by `tapin status` and tapin_status).
 *
 * @param {import("./client.mjs").AgentStatus} status
 * @returns {import("./client.mjs").AgentStatus}
 */
export function toPublicStatus(status) {
  return /** @type {import("./client.mjs").AgentStatus} */ (
    Object.fromEntries(
      PUBLIC_STATUS_KEYS.map((k) => [
        k,
        status[/** @type {keyof import("./client.mjs").AgentStatus} */ (k)],
      ]),
    )
  );
}

/**
 * Poll `status` until the event is seen or the timeout expires.
 *
 * @param {object} opts
 * @param {import("./client.mjs").AgentClient} opts.client
 * @param {"unlocked" | "done"} opts.event
 * @param {number} opts.timeoutSec
 * @param {() => number} opts.now
 * @param {(ms: number) => Promise<void>} opts.sleep
 * @param {number} [opts.pollMs]
 * @returns {Promise<{ ok: true, event: "unlocked" | "done", elapsedMs: number } | { ok: false, event: "unlocked" | "done", timeoutSec: number, lastState: string, lastDoneCount: number, elapsedMs: number }>}
 */
export async function waitForEvent({ client, event, timeoutSec, now, sleep, pollMs = POLL_MS }) {
  const start = now();
  const first = await client.status();
  const baseDone = typeof first.doneCount === "number" ? first.doneCount : 0;
  const deadline = start + timeoutSec * 1000;
  /** @param {import("./client.mjs").AgentStatus} st */
  const seen = (st) =>
    event === "unlocked"
      ? st.state === "unlocked"
      : (typeof st.doneCount === "number" ? st.doneCount : 0) > baseDone;
  let last = first;
  while (!seen(last) && now() < deadline) {
    await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
    last = await client.status();
  }
  if (seen(last)) return { ok: true, event, elapsedMs: now() - start };
  return {
    ok: false,
    event,
    timeoutSec,
    lastState: String(last.state),
    lastDoneCount: typeof last.doneCount === "number" ? last.doneCount : 0,
    elapsedMs: now() - start,
  };
}

/** @type {ToolDef[]} */
const TOOLS = [
  {
    name: "tapin_status",
    description:
      "Status of the running tapin stack: state, doneCount, current page host/title, selected sites. Works while locked.",
    inputSchema: emptyArgs(),
    run: (_args, ctx) =>
      withClient(ctx, async (client) =>
        textResult(stringify(toPublicStatus(await client.status()))),
      ),
  },
  {
    name: "tapin_snapshot",
    description: "Screenshot of the current browser page as a JPEG image.",
    inputSchema: emptyArgs(),
    run: (_args, ctx) =>
      withClient(ctx, async (client) => {
        const jpeg = await client.snap();
        return {
          content: [{ type: "image", data: jpeg.toString("base64"), mimeType: "image/jpeg" }],
        };
      }),
  },
  {
    name: "tapin_text",
    description: "Current page URL (query stripped) and visible text.",
    inputSchema: emptyArgs(),
    run: (_args, ctx) =>
      withClient(ctx, async (client) => textResult(stringify(await client.text()))),
  },
  {
    name: "tapin_navigate",
    description:
      "Navigate the browser to a URL (https, allowlisted hosts only; the gate enforces it).",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string", minLength: 1, maxLength: MAX_URL_LENGTH } },
      required: ["url"],
      additionalProperties: false,
    },
    run: (args, ctx) =>
      withClient(ctx, async (client) => {
        const url = String(args.url);
        const over = limitResult(url, MAX_URL_LENGTH, "url");
        if (over) return over;
        return actionResult(await client.navigate(url));
      }),
  },
  {
    name: "tapin_click",
    description: "Click an element by CSS selector or visible text (nth picks among matches).",
    inputSchema: {
      type: "object",
      properties: {
        selector: { type: "string", minLength: 1, maxLength: 2000 },
        text: { type: "string", minLength: 1, maxLength: 2000 },
        nth: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    validate: (args) => (!args.selector && !args.text ? ["provide selector or text"] : []),
    run: (args, ctx) =>
      withClient(ctx, async (client) =>
        actionResult(
          await client.click({
            selector: args.selector === undefined ? undefined : String(args.selector),
            text: args.text === undefined ? undefined : String(args.text),
            nth: args.nth === undefined ? undefined : Number(args.nth),
          }),
        ),
      ),
  },
  {
    name: "tapin_type",
    description:
      "Type text into the focused field (or the field matching selector) with real key events; never submits — the owner presses Done.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", minLength: 1, maxLength: MAX_TEXT_LENGTH },
        selector: { type: "string", minLength: 1, maxLength: 2000 },
        nth: { type: "integer", minimum: 0 },
        clear: { type: "boolean" },
      },
      required: ["text"],
      additionalProperties: false,
    },
    run: (args, ctx) =>
      withClient(ctx, async (client) => {
        const text = String(args.text);
        const over = limitResult(text, MAX_TEXT_LENGTH, "text");
        if (over) return over;
        return actionResult(
          await client.insert({
            text,
            selector: args.selector === undefined ? undefined : String(args.selector),
            nth: args.nth === undefined ? undefined : Number(args.nth),
            clear: args.clear === true ? true : undefined,
          }),
        );
      }),
  },
  {
    name: "tapin_wait_for_human",
    description:
      "Wait until the owner unlocks the vault (event=unlocked) or presses Done (event=done). Polls status every second.",
    inputSchema: {
      type: "object",
      properties: {
        event: { type: "string", enum: ["unlocked", "done"] },
        timeoutSec: { type: "number", minimum: 1, maximum: 86400 },
      },
      required: ["event"],
      additionalProperties: false,
    },
    run: (args, ctx) =>
      withClient(ctx, async (client) => {
        const event = /** @type {"unlocked" | "done"} */ (args.event);
        const timeoutSec =
          typeof args.timeoutSec === "number" ? args.timeoutSec : DEFAULT_TIMEOUT_SEC;
        const res = await waitForEvent({
          client,
          event,
          timeoutSec,
          now: ctx.now,
          sleep: ctx.sleep,
        });
        if (res.ok) return textResult(stringify({ event: res.event, elapsedMs: res.elapsedMs }));
        return textResult(
          `TIMEOUT: event "${event}" not observed within ${timeoutSec}s (state: ${res.lastState}, doneCount: ${res.lastDoneCount})`,
          true,
        );
      }),
  },
  {
    name: "tapin_close",
    description: "Close the running stack (works while locked).",
    inputSchema: emptyArgs(),
    run: (_args, ctx) =>
      withClient(ctx, async (client) => {
        await client.close();
        return textResult("closed");
      }),
  },
];

/**
 * @returns {Array<{ name: string, description: string, inputSchema: import("./protocol.mjs").JsonSchema }>}
 */
export function listTools() {
  return TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

/**
 * @param {string} name
 * @returns {ToolDef | undefined}
 */
export function findTool(name) {
  return TOOLS.find((tool) => tool.name === name);
}
