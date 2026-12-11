/**
 * The single route table for the gate (PLAN §4/I2, §5.5).
 *
 * Purpose: every gate route — its method, role, allowed states, agent-open requirement and
 * optional capability flag — is declared exactly once here. The phone route set, the
 * locked-OK set, the pre-unlock gate and the documentation table are all derived from this
 * data, so the legacy bug where three hand-maintained lists drifted apart cannot recur.
 *
 * Invariants this module protects:
 * - an unknown route, a route of the other role, and a route disabled by a capability flag
 *   all answer the same `404 {"error":"route"}`;
 * - method handling matches the legacy server: POST on a GET-only route is 404 `route`,
 *   any other wrong method is 405 `method`;
 * - agent routes marked `agentOpen` are 403 `locked` until the owner pressed Done; a
 *   restored session makes `status.loggedIn` true but never opens them;
 * - `status` and `close` are the only agent routes that work in every state, as I2 requires;
 * - the legacy routes removed by the §5.5 ruling (`apiget`, `auth`, `headers`, `reqkeys`,
 *   `captures`) and the in-gate phone page are intentionally absent.
 */

/**
 * @typedef {"locked" | "unlocked"} RouteState
 * @typedef {"phone" | "agent" | "both"} RouteRole
 * @typedef {"input" | "unsafe" | null} RouteRequirement
 */

/**
 * Declarative part of one route.
 *
 * @typedef {object} RouteInfo
 * @property {string} name
 * @property {"GET" | "POST"} method
 * @property {RouteRole} role
 * @property {readonly RouteState[]} states
 * @property {readonly RouteState[]} allowedStates Alias of `states`, matching the PLAN table wording.
 * @property {boolean} agentOpen Requires an open agent (Done pressed)
 * @property {RouteRequirement} requires Capability flag needed for the route to exist
 * @property {boolean} activity Counts as a real action for the idle timer
 * @property {string} note Human-readable behaviour shown in the generated docs table
 */

/**
 * @typedef {RouteInfo & { handler: string }} RouteSpec
 * @typedef {(ctx: import("./server.mjs").GateRuntime, body: Record<string, unknown>, query: URLSearchParams, role?: "phone" | "agent") => Promise<import("./server.mjs").HandlerResult>} RouteHandler
 * @typedef {RouteInfo & { handler: RouteHandler }} GateRoute
 */

/**
 * @param {string} name
 * @param {"GET" | "POST"} method
 * @param {RouteRole} role
 * @param {RouteState[]} states
 * @param {string} handler
 * @param {Partial<Omit<RouteInfo, "name" | "method" | "role" | "states" | "handler">>} [extra]
 * @returns {RouteSpec}
 */
function spec(name, method, role, states, handler, extra = {}) {
  const frozenStates = Object.freeze(states);
  return Object.freeze({
    name,
    method,
    role,
    states: frozenStates,
    allowedStates: frozenStates,
    handler,
    agentOpen: extra.agentOpen ?? false,
    requires: extra.requires ?? null,
    activity: extra.activity ?? true,
    note: extra.note ?? "",
  });
}

/** Ordered route declarations (the order is the documentation order). */
export const ROUTE_SPECS = Object.freeze([
  spec("frame", "GET", "phone", ["unlocked"], "frame", {
    activity: false,
    note: "JPEG + x-vw/x-vh; polling does not refresh idle",
  }),
  spec("status", "GET", "both", ["locked", "unlocked"], "status", {
    activity: false,
    note: "Both roles in every state; does not refresh idle",
  }),
  spec("snap", "GET", "agent", ["unlocked"], "snap", {
    agentOpen: true,
    note: "403 locked until the agent is open",
  }),
  spec("text", "GET", "agent", ["unlocked"], "text", {
    agentOpen: true,
    note: "Current URL (query stripped) + text, at most 8000 chars",
  }),
  spec("probe", "GET", "agent", ["unlocked"], "probe", {
    agentOpen: true,
    note: "Geometry/focus only, never field values",
  }),
  spec("nav", "POST", "agent", ["unlocked"], "nav", {
    agentOpen: true,
    note: "400 host not allowed unless the active policy allows the URL",
  }),
  spec("close", "POST", "agent", ["locked", "unlocked"], "close", {
    activity: false,
    note: "200 then orderly shutdown; works while locked",
  }),
  spec("click", "POST", "agent", ["unlocked"], "click", {
    agentOpen: true,
    requires: "input",
    note: "Only with agent.input",
  }),
  spec("insert", "POST", "agent", ["unlocked"], "insert", {
    agentOpen: true,
    requires: "input",
    note: "Only with agent.input; real key events, never submits, max 6000 chars",
  }),
  spec("cookies", "GET", "agent", ["unlocked"], "cookies", {
    agentOpen: true,
    requires: "unsafe",
    note: "Only with agent.unsafeCredentialAccess; one dev-scope site",
  }),
  spec("storage", "GET", "agent", ["unlocked"], "storage", {
    agentOpen: true,
    requires: "unsafe",
    note: "Only with agent.unsafeCredentialAccess; current page origin only",
  }),
  spec("reqlog", "GET", "agent", ["unlocked"], "reqlog", {
    agentOpen: true,
    requires: "unsafe",
    note: "Only with agent.unsafeCredentialAccess; in-memory metadata only",
  }),
  spec("fetch", "POST", "agent", ["unlocked"], "fetch", {
    agentOpen: true,
    requires: "unsafe",
    note: "Only with agent.unsafeCredentialAccess; replay in page, body capped at 20 KB",
  }),
  spec("tap", "POST", "phone", ["unlocked"], "tap"),
  spec("type", "POST", "phone", ["unlocked"], "type", {
    note: "Text at most 200 chars; never echoed or logged",
  }),
  spec("key", "POST", "phone", ["unlocked"], "key"),
  spec("scroll", "POST", "phone", ["unlocked"], "scroll"),
  spec("back", "POST", "phone", ["unlocked"], "back"),
  spec("goto", "POST", "phone", ["unlocked"], "goto", {
    note: "400 site unless a selected registry id; never a free URL",
  }),
  spec("done", "POST", "phone", ["unlocked"], "done", {
    note: "Saves the vault (merge) and opens the agent routes",
  }),
  spec("login", "POST", "phone", ["unlocked"], "login", {
    note: "Manual-login mode: re-locks the agent routes",
  }),
  spec("pair", "POST", "phone", ["locked", "unlocked"], "pair", {
    note: "Re-locks; 403 pairing closed after unlock",
  }),
  spec("unlock", "POST", "phone", ["locked", "unlocked"], "unlock", {
    note: "403 no unless locked; the gate derives the key from the passphrase",
  }),
  spec("unlock-vaultkey", "POST", "phone", ["locked", "unlocked"], "unlock-vaultkey", {
    note: "403 no unless locked; the UI forwards the 32-byte vault key",
  }),
  spec("lock", "POST", "phone", ["locked", "unlocked"], "lock", {
    activity: false,
    note: "200 then orderly shutdown; saves first when unlocked",
  }),
]);

/** The PLAN's name for the single source of truth (declarations; handlers are keys). */
export const ROUTES = ROUTE_SPECS;

/** @param {RouteRole} routeRole @param {"phone" | "agent"} role @returns {boolean} */
function roleAllows(routeRole, role) {
  return routeRole === "both" || routeRole === role;
}

/** @param {RouteInfo} entry @param {string} method @returns {{ status: number, body: { error: string } } | null} */
function methodRejection(entry, method) {
  if (entry.method === "POST") {
    return method === "POST" ? null : { status: 405, body: { error: "method" } };
  }
  if (method === "GET") return null;
  if (method === "POST") return { status: 404, body: { error: "route" } };
  return { status: 405, body: { error: "method" } };
}

/**
 * @template {RouteInfo} T
 * @typedef {object} GateDecisionOk
 * @property {true} ok
 * @property {T} route
 */

/**
 * @typedef {object} GateDecisionReject
 * @property {false} ok
 * @property {number} status
 * @property {{ error: string }} body
 */

/**
 * Apply the legacy gate order to one request: route/role, method, state, agent-open.
 *
 * @template {RouteInfo} T
 * @param {readonly T[]} table
 * @param {{ name: string, method: string, role: "phone" | "agent", state: RouteState, agentOpen: boolean }} request
 * @returns {GateDecisionOk<T> | GateDecisionReject}
 */
export function decideGate(table, request) {
  const route = table.find((entry) => entry.name === request.name);
  if (!route || !roleAllows(route.role, request.role)) {
    return { ok: false, status: 404, body: { error: "route" } };
  }
  // Legacy order: the locked/agent-open gates run before the method fallback, so a locked
  // route answers 403 even when the method is wrong.
  if (!route.states.includes(request.state)) {
    return { ok: false, status: 403, body: { error: "locked" } };
  }
  if (route.agentOpen && !request.agentOpen) {
    return { ok: false, status: 403, body: { error: "locked" } };
  }
  const badMethod = methodRejection(route, request.method);
  if (badMethod) return { ok: false, ...badMethod };
  return { ok: true, route };
}

/** @param {RouteSpec} entry @param {{ input: boolean, unsafeCredentialAccess: boolean }} flags @returns {boolean} */
function enabled(entry, flags) {
  if (entry.requires === "input") return flags.input;
  if (entry.requires === "unsafe") return flags.unsafeCredentialAccess;
  return true;
}

/**
 * Build the runtime table: capability-disabled routes are omitted, so they answer exactly
 * like unknown routes.
 *
 * @param {Record<string, RouteHandler>} handlers
 * @param {{ input: boolean, unsafeCredentialAccess: boolean }} flags
 * @returns {readonly GateRoute[]}
 * @throws {TypeError} When a declared handler is missing or not a function.
 */
export function createRouteTable(handlers, flags) {
  const table = ROUTE_SPECS.filter((entry) => enabled(entry, flags)).map((entry) => {
    const handler = handlers[entry.handler];
    if (typeof handler !== "function") {
      throw new TypeError(`gate route ${entry.name}: missing handler ${entry.handler}`);
    }
    return Object.freeze({
      name: entry.name,
      method: entry.method,
      role: entry.role,
      states: entry.states,
      allowedStates: entry.allowedStates,
      agentOpen: entry.agentOpen,
      requires: entry.requires,
      activity: entry.activity,
      note: entry.note,
      handler,
    });
  });
  return Object.freeze(table);
}

/** @param {readonly RouteSpec[]} specs @param {"phone" | "agent"} role @returns {ReadonlySet<string>} */
function routeSet(specs, role) {
  return new Set(specs.filter((entry) => roleAllows(entry.role, role)).map((entry) => entry.name));
}

/** Routes the phone role may call, derived from the table. */
export const PHONE_ROUTES = routeSet(ROUTE_SPECS, "phone");
/** Routes the agent role may call, derived from the table (all capability routes declared). */
export const AGENT_ROUTES = routeSet(ROUTE_SPECS, "agent");
/** Routes the gate lets through while locked, for either role. */
export const LOCKED_OK_ROUTES = new Set(
  ROUTE_SPECS.filter((entry) => entry.states.includes("locked")).map((entry) => entry.name),
);
/** The pre-unlock (no browser) allow set; derived, not hand-maintained. */
export const PRE_UNLOCK_ROUTES = LOCKED_OK_ROUTES;
/** Routes that do not count as real actions for the idle timer. */
export const POLLING_ROUTES = new Set(
  ROUTE_SPECS.filter((entry) => !entry.activity).map((entry) => entry.name),
);
