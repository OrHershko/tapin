/**
 * Scripted browser page for the gate tests' optional `session.page` helpers.
 *
 * `page.evaluate(callback, argument)` temporarily installs the browser globals the helper
 * callbacks expect (document, location, storage, fetch), calls the callback and restores
 * everything. No real browser and no network are involved.
 */

/**
 * @typedef {object} ScriptedPageOptions
 * @property {string} [title]
 * @property {string} [origin]
 * @property {Record<string, string>} [local]
 * @property {Record<string, string>} [session]
 * @property {{ status?: number, headers?: Record<string, string>, body?: string }} [response]
 * @property {boolean} [fetchError]
 */

/**
 * @typedef {{ status: number, headers: Record<string, string>, body: string }} PageResponse
 * @typedef {{ url: string, init: Record<string, unknown> }} FetchCall
 * @typedef {object} PageState
 * @property {string} title
 * @property {string} origin
 * @property {Record<string, string>} local
 * @property {Record<string, string>} session
 * @property {PageResponse} response
 * @property {boolean} fetchError
 * @property {FetchCall[]} fetches
 * @property {Array<[number, number]>} clicks
 * @property {unknown[]} evaluations
 */

/**
 * @param {Record<string, string>} entries
 * @returns {{ length: number, key: (index: number) => string | null, getItem: (key: string) => string | null }}
 */
function createStorage(entries) {
  const keys = Object.keys(entries);
  return {
    length: keys.length,
    key: (index) => keys[index] ?? null,
    getItem: (key) => entries[key] ?? null,
  };
}

/** @returns {Record<string, unknown>} */
function createElement() {
  return {
    tagName: "INPUT",
    type: "text",
    placeholder: "Email",
    value: "filled-value",
    offsetParent: {},
    getBoundingClientRect: () => ({ x: 10, y: 20, width: 100, height: 30 }),
    getAttribute: () => null,
  };
}

/**
 * @param {PageState} state
 * @param {Record<string, unknown>} element
 * @returns {() => void} Restores the globals.
 */
function installScope(state, element) {
  const names = ["document", "location", "localStorage", "sessionStorage", "fetch"];
  const saved = /** @type {Record<string, unknown>} */ ({});
  const present = /** @type {Record<string, boolean>} */ ({});
  const scope = /** @type {Record<string, unknown>} */ (globalThis);
  for (const name of names) {
    present[name] = name in scope;
    saved[name] = scope[name];
  }
  scope.document = { activeElement: element, querySelectorAll: () => [element] };
  scope.location = { origin: state.origin };
  // eslint-disable-next-line n/no-unsupported-features/node-builtins -- assigned for in-page callbacks, not a Node builtin
  scope.localStorage = createStorage(state.local);
  // eslint-disable-next-line n/no-unsupported-features/node-builtins -- assigned for in-page callbacks, not a Node builtin
  scope.sessionStorage = createStorage(state.session);
  scope.fetch = async (/** @type {string} */ url, /** @type {Record<string, unknown>} */ init) => {
    state.fetches.push({ url, init });
    if (state.fetchError) throw new Error("network down");
    const response = state.response;
    return {
      status: response.status,
      headers: {
        forEach: (/** @type {(value: string, key: string) => void} */ callback) => {
          for (const [key, value] of Object.entries(response.headers)) callback(value, key);
        },
      },
      text: async () => response.body,
    };
  };
  return () => {
    for (const name of names) {
      if (present[name]) scope[name] = saved[name];
      else delete scope[name];
    }
  };
}

/**
 * @param {PageState} state
 * @param {Record<string, unknown>} element
 * @returns {Record<string, unknown>}
 */
function createPage(state, element) {
  return {
    title: async () => state.title,
    mouse: {
      click: async (/** @type {number} */ x, /** @type {number} */ y) => {
        state.clicks.push([x, y]);
      },
    },
    /**
     * @param {(...args: never[]) => unknown} callback
     * @param {unknown} [argument]
     * @returns {Promise<unknown>}
     */
    async evaluate(callback, argument) {
      state.evaluations.push(argument);
      const restore = installScope(state, element);
      try {
        return await /** @type {(...args: unknown[]) => unknown} */ (callback)(argument);
      } finally {
        restore();
      }
    },
  };
}

/**
 * @param {ScriptedPageOptions} options
 * @returns {PageState}
 */
function buildState(options) {
  return /** @type {PageState} */ ({
    title: options.title ?? "Example page",
    origin: options.origin ?? "https://www.example.com",
    local: options.local ?? { theme: "dark" },
    session: options.session ?? { step: "1" },
    response: {
      status: options.response?.status ?? 200,
      headers: options.response?.headers ?? { "content-type": "text/plain" },
      body: options.response?.body ?? "ok",
    },
    fetchError: options.fetchError ?? false,
    fetches: [],
    clicks: [],
    evaluations: [],
  });
}

/**
 * @param {ScriptedPageOptions} [options]
 * @returns {{ page: Record<string, unknown>, state: Record<string, unknown> }}
 */
export function createScriptedPage(options = {}) {
  const state = buildState(options);
  return {
    page: createPage(state, createElement()),
    state: /** @type {Record<string, unknown>} */ (state),
  };
}
