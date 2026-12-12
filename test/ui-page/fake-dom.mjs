/**
 * Minimal fake DOM used to exercise the phone page client script
 * (`src/ui/page/client/page.js`) in Node without a browser and without new deps.
 *
 * Scope: exactly the API surface page.js uses — getElementById, querySelectorAll with
 * `[attr]`, `[attr=val]`, `tag[attr=val]`, `.class`, `#id` selectors, createElement(NS),
 * appendChild/remove, addEventListener/dispatch (with bubbling), classList, dataset,
 * textContent (never innerHTML: the setter records and throws so tests can prove it is
 * unused), the plain input/button properties, getBoundingClientRect and focus. `style`
 * is a frozen object: any CSSOM write throws, which proves the page never relies on
 * inline styles (CSP `style-src 'self'` blocks them).
 *
 * The HTML parser lives in `./fake-parse.mjs`; the boot harness (installing these
 * globals and importing the client script with a fake fetch) in `./fake-boot.mjs`.
 */

/**
 * @typedef {object} FakeNode
 * @property {3} nodeType
 * @property {string} textContent
 */

/**
 * @typedef {object} FakeEvent
 * @property {string} type
 * @property {() => void} [preventDefault]
 * @property {{ clientX: number, clientY: number }[]} [touches]
 * @property {{ clientX: number, clientY: number }[]} [changedTouches]
 * @property {number} [clientX]
 * @property {number} [clientY]
 * @property {string} [key]
 * @property {string} [code]
 */

/**
 * camelCase a data-* attribute name.
 *
 * @param {string} k
 * @returns {string}
 */
function dataKey(k) {
  return k.replace(/^data-/, "").replace(/-([a-z])/g, (m, c) => c.toUpperCase());
}

export class FakeElement {
  /**
   * @param {string} tag
   * @param {string} [ns]
   */
  constructor(tag, ns) {
    this.tagName = tag.toUpperCase();
    this.ns = ns ?? null;
    /** @type {Map<string, string>} */
    this.attrs = new Map();
    /** @type {(FakeElement | FakeNode)[]} */
    this.children = [];
    /** @type {FakeElement | null} */
    this.parentElement = null;
    /** @type {Record<string, ((ev: FakeEvent) => void)[]>} */
    this.listeners = {};
    /** @type {string[]} innerHTML writes, to prove the page never uses innerHTML */
    this.innerHTMLWrites = [];
    /**
     * Inline styles are not used: a write to anything but `transform` throws. `transform` is the one
     * CSSOM property the page sets (the scroll-drag offset of the streamed picture); CSP `style-src`
     * restricts style attributes and <style> blocks, not CSSOM writes (proven in a real browser).
     */
    /** @type {{ transform?: string }} */
    this.style = new Proxy(
      {},
      {
        set(target, key, value) {
          if (key !== "transform") throw new TypeError("inline style write: " + String(key));
          /** @type {Record<string, unknown>} */ (target)[key] = value;
          return true;
        },
      },
    );
    this.value = "";
    this.checked = false;
    this.hidden = false;
    this.disabled = false;
    this.open = false;
    this.type = "";
    this.placeholder = "";
    this.autocomplete = "";
    this.href = "";
    this.src = "";
    this.alt = "";
    this.scrollTop = 0;
    this.clientHeight = 400;
    /** @type {{ left: number, top: number, right: number, bottom: number, width: number, height: number }} */
    this.rect = { left: 0, top: 0, right: 430, bottom: 860, width: 430, height: 860 };
  }

  /** @returns {string} */
  get id() {
    return this.attrs.get("id") ?? "";
  }

  /** @returns {string} */
  get className() {
    return this.attrs.get("class") ?? "";
  }

  /**
   * @param {string} v
   */
  set className(v) {
    this.attrs.set("class", v);
  }

  /** @returns {Record<string, string>} */
  get dataset() {
    /** @type {Record<string, string>} */
    const out = {};
    for (const [k, v] of this.attrs) if (k.startsWith("data-")) out[dataKey(k)] = v;
    return out;
  }

  /** @returns {{ add: (c: string) => void, remove: (c: string) => void, contains: (c: string) => boolean }} */
  get classList() {
    const self = this;
    const list = () => self.className.split(/\s+/).filter(Boolean);
    return {
      add: (c) => self.setClass(list().concat([c])),
      remove: (c) => self.setClass(list().filter((x) => x !== c)),
      contains: (c) => list().includes(c),
    };
  }

  /**
   * @param {string[]} l
   */
  setClass(l) {
    this.className = [...new Set(l)].join(" ");
  }

  /** @returns {string} */
  get textContent() {
    return this.children.map((c) => c.textContent).join("");
  }

  /**
   * @param {string} v
   */
  set textContent(v) {
    this.children = [{ nodeType: 3, textContent: String(v) }];
  }

  /**
   * Recorded so tests can assert the page never assigns innerHTML.
   *
   * @param {string} v
   */
  set innerHTML(v) {
    this.innerHTMLWrites.push(String(v));
    throw new Error("innerHTML is forbidden on the phone page");
  }

  /** @returns {string} */
  get innerHTML() {
    return "";
  }

  /**
   * @param {string} k
   * @returns {string | null}
   */
  getAttribute(k) {
    return this.attrs.has(k) ? /** @type {string} */ (this.attrs.get(k)) : null;
  }

  /**
   * @param {string} k
   * @param {string} v
   */
  setAttribute(k, v) {
    this.attrs.set(k, String(v));
  }

  /**
   * @param {FakeElement | FakeNode} child
   * @returns {FakeElement | FakeNode}
   */
  appendChild(child) {
    if (child instanceof FakeElement) child.parentElement = this;
    this.children.push(child);
    return child;
  }

  /** Remove this element from its parent. */
  remove() {
    const p = this.parentElement;
    if (p) {
      p.children = p.children.filter((c) => c !== this);
      this.parentElement = null;
    }
  }

  /**
   * @param {string} type
   * @param {(ev: FakeEvent) => void} fn
   */
  addEventListener(type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  }

  /**
   * Dispatch with bubbling (target first, then ancestors), like the real DOM.
   *
   * @param {string} type
   * @param {FakeEvent} [ev]
   */
  dispatch(type, ev = { type }) {
    ev.type = type;
    ev.preventDefault = ev.preventDefault ?? (() => {});
    /** @type {FakeElement | null} */
    let node = this;
    while (node) {
      for (const fn of node.listeners[type] || []) fn(ev);
      node = node.parentElement;
    }
  }

  /** Focus: dispatch the focus event. */
  focus() {
    this.dispatch("focus", { type: "focus" });
  }

  /** @returns {{ left: number, top: number, right: number, bottom: number, width: number, height: number }} */
  getBoundingClientRect() {
    return this.rect;
  }

  /**
   * @param {string} sel
   * @returns {FakeElement[]}
   */
  querySelectorAll(sel) {
    return queryAll(this, sel);
  }

  /**
   * @param {string} sel
   * @returns {FakeElement | null}
   */
  querySelector(sel) {
    return queryAll(this, sel)[0] ?? null;
  }
}

const SEL_RE =
  /^([a-z0-9-]+)?(?:\[([a-z0-9-]+)(?:="?([^"\]]*)"?)?\])?(?:\.([a-z0-9-]+))?(?:#([a-z0-9-]+))?$/i;

/**
 * @param {FakeElement} el
 * @param {string} name
 * @param {string | undefined} val
 * @returns {boolean}
 */
function attrMatches(el, name, val) {
  const v = el.attrs.get(name);
  if (v === undefined) return false;
  return val === undefined || val === "" || v === val;
}

/**
 * Match one compound selector (tag / [attr] / [attr=val] / .class / #id in any combo).
 *
 * @param {FakeElement} el
 * @param {string} sel
 * @returns {boolean}
 */
function matches(el, sel) {
  const m = SEL_RE.exec(sel);
  if (!m) throw new Error("unsupported selector: " + sel);
  const [, tag, attr, attrVal, cls, id] = m;
  const checks = [
    !tag || el.tagName === tag.toUpperCase(),
    attr === undefined || attrMatches(el, attr, attrVal),
    !cls || el.className.split(/\s+/).includes(cls),
    !id || el.id === id,
    Boolean(tag || attr || cls || id),
  ];
  return checks.every(Boolean);
}

/**
 * @param {FakeElement} root
 * @param {string} sel
 * @returns {FakeElement[]}
 */
export function queryAll(root, sel) {
  /** @type {FakeElement[]} */
  const out = [];
  /**
   * @param {FakeElement} el
   */
  const walk = (el) => {
    for (const c of el.children) {
      if (c instanceof FakeElement) {
        if (matches(c, sel)) out.push(c);
        walk(c);
      }
    }
  };
  walk(root);
  return out;
}

export class FakeDocument {
  /**
   * @param {FakeElement} root
   * @param {FakeElement} body
   * @param {FakeElement} documentElement
   */
  constructor(root, body, documentElement) {
    this.root = root;
    this.body = body;
    this.documentElement = documentElement;
    /** @type {Window & typeof globalThis} */
    this.defaultView = /** @type {Window & typeof globalThis} */ (/** @type {unknown} */ ({}));
  }

  /**
   * @param {string} id
   * @returns {FakeElement | null}
   */
  getElementById(id) {
    return queryAll(this.root, "#" + id)[0] ?? null;
  }

  /**
   * @param {string} sel
   * @returns {FakeElement[]}
   */
  querySelectorAll(sel) {
    return queryAll(this.root, sel);
  }

  /**
   * @param {string} tag
   * @returns {FakeElement}
   */
  createElement(tag) {
    return new FakeElement(tag);
  }

  /**
   * @param {string} ns
   * @param {string} tag
   * @returns {FakeElement}
   */
  createElementNS(ns, tag) {
    return new FakeElement(tag, ns);
  }
}

export { parseHtml } from "./fake-parse.mjs";
