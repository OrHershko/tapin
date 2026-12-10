/**
 * Site-file schema and validator (PLAN §5.2). Invariants: every `Site` comes only from
 * `validateSite` (strict shape, unknown keys rejected, bounded fields, https loginUrl with a
 * public hostname, patterns compiled once into anchored frozen RegExps); no pattern may match
 * loopback/metadata hosts or be backtracking-prone (nested quantifiers like `(a+)+`, `(.*)*`);
 * the loginUrl host must be inside the site's own family. Failures are ConfigErrors.
 */
import { ConfigError } from "../errors.mjs";
/**
 * A validated site (object, arrays and RegExp elements frozen; regexes have no flags).
 * @typedef {object} Site
 * @property {string} id Slug `^[a-z][a-z0-9-]{1,31}$` @property {string} label 1..64 chars
 * @property {string} loginUrl https login URL, public hostname
 * @property {readonly RegExp[]} hosts anchored regexes for the site's own navigable hostnames
 * @property {readonly RegExp[]} family anchored regexes for every hostname attributed to the site (must cover the login host)
 * @property {readonly RegExp[]} ssoHosts anchored regexes for SSO/IdP hosts allowed as top-level navigation
 * @property {string | null} notes optional free text <= 500 chars @property {boolean} allowPort non-443 port allowed
 */
/** @typedef {object} Quant @property {number} min @property {number | null} max (null = unbounded) */
/**
 * Regex parse-tree node (all fields always present so tsc narrows on `type`).
 * @typedef {object} ReNode
 * @property {"seq"|"alt"|"group"|"atom"|"class"} type @property {Quant|null} quant
 * @property {ReNode[]} children (seq/alt) @property {ReNode|null} body (group)
 * @property {string} ch @property {boolean} escaped @property {boolean} negated @property {Set<string>} chars @property {boolean} overlapAll
 */
/** @typedef {object} ClassInfo @property {boolean} negated @property {Set<string>} chars @property {boolean} overlapAll */
const ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/;
const LABEL_MAX = 64;
const NOTES_MAX = 500;
const URL_MAX = 2048;
const REGEX_MAX = 200;
/** Keys a site file may contain; anything else is rejected. */
const ALLOWED_KEYS = new Set("id label loginUrl hosts family ssoHosts notes allowPort".split(" "));
const REQUIRED_KEYS = ["id", "label", "loginUrl", "hosts", "family", "ssoHosts"];
/** Host strings no site regex may ever match (loopback / metadata / encoded IP forms). */
const FORBIDDEN = Object.freeze(
  "localhost 127.0.0.1 10.0.0.1 192.168.1.1 169.254.169.254 [::1] 0x7f000001 2130706433".split(" "),
);
/** @param {unknown} e @returns {string} */
function errText(e) {
  return e instanceof Error ? e.message : String(e);
}
/**
 * Validate one site object (raw parsed JSON, or an already-validated Site — both work).
 * @param {unknown} obj @param {string} [where] label used in error messages (file name / index)
 * @returns {Site}
 * @throws {ConfigError} On any rule violation.
 */
export function validateSite(obj, where = "site") {
  checkShape(obj, where);
  const o = /** @type {Record<string, unknown>} */ (obj);
  const allowPort = checkAllowPort(o.allowPort, where);
  const id = checkId(o.id, where);
  const label = checkText(o.label, "label", 1, LABEL_MAX, where);
  const loginUrl = checkLoginUrl(o.loginUrl, allowPort, where);
  const hosts = checkRegexList(o.hosts, "hosts", where);
  const family = checkRegexList(o.family, "family", where);
  const ssoHosts = checkRegexList(o.ssoHosts, "ssoHosts", where);
  const notes =
    o.notes === undefined || o.notes === null
      ? null
      : checkText(o.notes, "notes", 0, NOTES_MAX, where);
  if (hosts.length === 0) throw new ConfigError(`${where}: hosts must not be empty`);
  if (family.length === 0) throw new ConfigError(`${where}: family must not be empty`);
  const loginHost = new URL(loginUrl).hostname;
  if (!family.some((re) => re.test(loginHost))) {
    throw new ConfigError(
      `${where}: loginUrl host "${loginHost}" is not matched by any family regex`,
    );
  }
  return Object.freeze({ id, label, loginUrl, hosts, family, ssoHosts, notes, allowPort });
}
/** @param {unknown} obj @param {string} where @returns {void} */
function checkShape(obj, where) {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    throw new ConfigError(`${where}: site must be a plain JSON object`);
  }
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.has(key)) throw new ConfigError(`${where}: unknown key "${key}"`);
  }
  for (const key of REQUIRED_KEYS) {
    if (!Object.hasOwn(obj, key)) throw new ConfigError(`${where}: missing required key "${key}"`);
  }
}
/** @param {unknown} value @param {string} where @returns {boolean} */
function checkAllowPort(value, where) {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new ConfigError(`${where}: allowPort must be a boolean`);
  return value;
}
/** @param {unknown} value @param {string} where @returns {string} */
function checkId(value, where) {
  if (typeof value !== "string" || !ID_RE.test(value)) {
    throw new ConfigError(
      `${where}: id must match ${ID_RE} (got ${JSON.stringify(String(value))})`,
    );
  }
  return value;
}
/** @param {unknown} v @param {string} field @param {number} min @param {number} max @param {string} where @returns {string} */
function checkText(v, field, min, max, where) {
  if (typeof v !== "string" || v.length < min || v.length > max) {
    throw new ConfigError(`${where}: ${field} must be a string of ${min}..${max} chars`);
  }
  return v;
}
/** @param {unknown} value @param {boolean} allowPort @param {string} where @returns {string} */
function checkLoginUrl(value, allowPort, where) {
  if (typeof value !== "string" || value.length === 0 || value.length > URL_MAX) {
    throw new ConfigError(
      `${where}: loginUrl must be a non-empty string of at most ${URL_MAX} chars`,
    );
  }
  let u;
  try {
    u = new URL(value);
  } catch (e) {
    throw new ConfigError(`${where}: loginUrl "${value.slice(0, 80)}" is not a valid URL`, {
      cause: e,
    });
  }
  if (u.protocol !== "https:") {
    throw new ConfigError(`${where}: loginUrl must use https: (got "${u.protocol}")`);
  }
  checkLoginParts(u, allowPort, where);
  if (!isPublicHostname(u.hostname)) {
    throw new ConfigError(`${where}: loginUrl host "${u.hostname}" is not a public hostname`);
  }
  return value;
}
/** @param {URL} u @param {boolean} allowPort @param {string} where @returns {void} */
function checkLoginParts(u, allowPort, where) {
  if (u.username !== "" || u.password !== "") {
    throw new ConfigError(`${where}: loginUrl must not carry userinfo`);
  }
  if (u.port !== "" && u.port !== "443" && !allowPort) {
    throw new ConfigError(`${where}: loginUrl port :${u.port} requires "allowPort": true`);
  }
}
/**
 * Public = multi-label DNS hostname: no IP literal (the URL parser normalizes 0x/decimal/octal
 * IPv4 forms to dotted quad, which IPV4_RE then catches), no IPv6 brackets, no localhost.
 * @param {string} h @returns {boolean}
 */
function isPublicHostname(h) {
  if (h.length === 0 || h.length > 253) return false;
  if (h.startsWith("[")) return false;
  if (IPV4_RE.test(h)) return false;
  if (!HOSTNAME_RE.test(h)) return false;
  return h !== "localhost" && !h.endsWith(".localhost");
}
/** @param {unknown} value @param {string} field @param {string} where @returns {readonly RegExp[]} frozen */
function checkRegexList(value, field, where) {
  if (!Array.isArray(value)) {
    throw new ConfigError(`${where}: ${field} must be an array of anchored regex strings`);
  }
  return Object.freeze(value.map((item) => compileAnchored(item, field, where)));
}
/** @param {unknown} item @param {string} field @param {string} where @returns {string} */
function regexSource(item, field, where) {
  if (typeof item === "string") return item;
  if (item instanceof RegExp) {
    if (item.flags !== "") {
      throw new ConfigError(`${where}: ${field} regex must not have flags (got "${item.flags}")`);
    }
    return item.source;
  }
  throw new ConfigError(`${where}: ${field} entries must be regex strings (got ${errText(item)})`);
}
/**
 * Compile one anchored pattern, rejecting forbidden matches and ReDoS-prone shapes.
 * @param {unknown} item @param {string} field @param {string} where @returns {RegExp} frozen
 */
function compileAnchored(item, field, where) {
  const source = regexSource(item, field, where);
  if (source.length === 0 || source.length > REGEX_MAX) {
    throw new ConfigError(`${where}: ${field} regex length must be 1..${REGEX_MAX} chars`);
  }
  if (!source.startsWith("^") || !source.endsWith("$")) {
    throw new ConfigError(
      `${where}: ${field} regex must be anchored (^...$): "${source.slice(0, 60)}"`,
    );
  }
  let re;
  try {
    re = new RegExp(source);
  } catch (e) {
    throw new ConfigError(`${where}: ${field} regex does not compile: ${errText(e)}`, { cause: e });
  }
  for (const bad of FORBIDDEN) {
    if (re.test(bad)) throw new ConfigError(`${where}: ${field} regex must not match "${bad}"`);
  }
  if (isRedosProne(source)) {
    throw new ConfigError(
      `${where}: ${field} regex is catastrophic-backtracking-prone: "${source.slice(0, 60)}"`,
    );
  }
  return Object.freeze(re);
}
// ---- ReDoS detector: reject quantified groups whose body contains an inner quantified atom
// ---- not anchored by a disjoint mandatory follower (`(a+)+`, `(.*)*`, `((a+))+`, `(a?)+`).
// ---- The standard subdomain shape `(?:[a-z0-9-]+\.)*` stays allowed (the `\.` anchors it).

/** @returns {Omit<ReNode, "type">} */
function nodeDefaults() {
  return {
    quant: null,
    children: [],
    body: null,
    ch: "",
    escaped: false,
    negated: false,
    chars: new Set(),
    overlapAll: false,
  };
}
/** @param {ReNode["type"]} type @param {Partial<ReNode>} extra @returns {ReNode} */
function mkNode(type, extra) {
  return { ...nodeDefaults(), type, ...extra };
}
/** @param {string} e @returns {ClassInfo | null} class shorthand (`\d`,`\w`,`\s` + negations), else null */
function escapeClass(e) {
  if (e === "d" || e === "D")
    return { negated: e === "D", chars: new Set("0123456789".split("")), overlapAll: e === "D" };
  if (e === "w" || e === "W") {
    return {
      negated: e === "W",
      chars: new Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_".split("")),
      overlapAll: e === "W",
    };
  }
  if (e === "s" || e === "S")
    return {
      negated: e === "S",
      chars: new Set([" ", "\t", "\n", "\r", "\f", "\v"]),
      overlapAll: e === "S",
    };
  return null;
}
/** @param {Set<string>} chars @param {string} lo @param {string} hi @returns {boolean} false when too wide to enumerate */
function addRange(chars, lo, hi) {
  const a = lo.codePointAt(0);
  const b = hi.codePointAt(0);
  if (a === undefined || b === undefined || b < a || b - a > 1024) return false;
  for (let c = a; c <= b; c++) chars.add(String.fromCodePoint(c));
  return true;
}
/** @param {string} s @param {number} j @returns {{ ch: string, wide: boolean, next: number }} */
function readClassChar(s, j) {
  if (s[j] !== "\\") return { ch: s[j], wide: false, next: j + 1 };
  const e = s[j + 1] ?? "";
  if ("dDwWsS".includes(e)) return { ch: e, wide: true, next: j + 2 };
  return { ch: e, wide: false, next: j + 2 };
}
/** @param {string} s @param {number} j @param {Set<string>} chars @returns {{ wide: boolean, next: number }} */
function readClassMember(s, j, chars) {
  const lo = readClassChar(s, j);
  let next = lo.next;
  let wide = lo.wide;
  if (s[next] === "-" && s[next + 1] !== "]" && s[next + 1] !== undefined && !lo.wide) {
    const hi = readClassChar(s, next + 1);
    next = hi.next;
    wide = hi.wide || !addRange(chars, lo.ch, hi.ch);
  } else if (!lo.wide) {
    chars.add(lo.ch);
  }
  return { wide, next };
}
/** @param {string} s @param {number} i index of "[" @returns {[ClassInfo, number]} info + index after "]" */
function parseClass(s, i) {
  let j = i + 1;
  const negated = s[j] === "^";
  if (negated) j += 1;
  const chars = new Set();
  let overlapAll = false;
  let first = true;
  while (j < s.length && (s[j] !== "]" || first)) {
    first = false;
    const m = readClassMember(s, j, chars);
    j = m.next;
    overlapAll = overlapAll || m.wide;
  }
  if (chars.size > 1024) overlapAll = true;
  return [{ negated, chars, overlapAll }, j + 1];
}
/** @param {string} s @param {number} i @param {ReNode} node @returns {number} index after any quantifier */
function readQuant(s, i, node) {
  const c = s[i];
  if (c === "+" || c === "*" || c === "?") {
    node.quant = c === "?" ? { min: 0, max: 1 } : { min: 1, max: null };
    return i + 1 + (s[i + 1] === "?" || s[i + 1] === "+" ? 1 : 0);
  }
  if (c === "{") {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(s.slice(i));
    if (m) {
      const min = Number(m[1]);
      node.quant = { min, max: m[2] === undefined ? min : m[2] === "" ? null : Number(m[2]) };
      return i + m[0].length + (s[i + m[0].length] === "?" ? 1 : 0);
    }
  }
  return i;
}
/**
 * @param {string} s @param {number} i @param {boolean} inGroup stop at the enclosing ")"
 * @returns {[ReNode, number]} the parsed node and the next index
 */
function parse(s, i, inGroup) {
  /** @type {ReNode[][]} */
  const branches = [[]];
  let j = i;
  while (j < s.length) {
    const c = s[j];
    if (c === ")" && inGroup) break;
    if (c === "|") {
      branches.push([]);
      j += 1;
      continue;
    }
    /** @type {ReNode} */
    let node;
    if (c === "(") {
      const [body, k] = parse(s, j + 1, true);
      node = mkNode("group", { body });
      j = readQuant(s, k + 1, node);
    } else if (c === "[") {
      const [cls, k] = parseClass(s, j);
      node = mkNode("class", cls);
      j = readQuant(s, k, node);
    } else if (c === "\\") {
      const e = s[j + 1] ?? "";
      const cls = escapeClass(e);
      node = cls ? mkNode("class", cls) : mkNode("atom", { ch: e, escaped: true });
      j = readQuant(s, j + 2, node);
    } else {
      node = mkNode("atom", { ch: c });
      j = readQuant(s, j + 1, node);
    }
    branches[branches.length - 1].push(node);
  }
  const seqs = branches.map((children) => mkNode("seq", { children }));
  const node = seqs.length === 1 ? seqs[0] : mkNode("alt", { children: seqs });
  return [node, j];
}
/** @param {ReNode} node @returns {ClassInfo} */
function toClass(node) {
  if (node.type === "class")
    return { negated: node.negated, chars: node.chars, overlapAll: node.overlapAll };
  if (node.type === "atom" && node.ch === "." && !node.escaped) {
    return { negated: false, chars: new Set(), overlapAll: true };
  }
  if (node.type === "atom") return { negated: false, chars: new Set([node.ch]), overlapAll: false };
  return { negated: false, chars: new Set(), overlapAll: true };
}
/**
 * True when `next` (the mandatory follower of a quantified atom) cannot start with a char the
 * atom can also match, i.e. the repetition boundary is unambiguous.
 * @param {ReNode} atom @param {ReNode} next @returns {boolean}
 */
function disjointFollow(atom, next) {
  const a = toClass(atom);
  const b = toClass(next);
  if (a.overlapAll || b.overlapAll || a.negated || b.negated) return false;
  for (const ch of b.chars) if (a.chars.has(ch)) return false;
  return true;
}
/** @param {ReNode} node @returns {boolean} */
function seqAmbiguous(node) {
  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i];
    if (child.quant === null) continue;
    if (child.type !== "group") {
      const next = node.children[i + 1];
      if (next === undefined || !disjointFollow(child, next)) return true;
    }
  }
  return false;
}
/** @param {ReNode} node @returns {boolean} subtree holds an unanchored quantified atom / ambiguous alternation */
function ambiguousInside(node) {
  if (node.type === "seq") return seqAmbiguous(node) || node.children.some(ambiguousInside);
  if (node.type === "alt") return node.children.some(ambiguousInside);
  if (node.type === "group") return ambiguousInside(node.body ?? mkNode("seq", {}));
  return false;
}
/** @param {ReNode} node @returns {boolean} */
function hasDanger(node) {
  if (node.type === "seq" || node.type === "alt") return node.children.some(hasDanger);
  if (node.type === "group") {
    const body = node.body ?? mkNode("seq", {});
    return (node.quant !== null && ambiguousInside(body)) || hasDanger(body);
  }
  return false;
}
/** @param {string} source compiled, anchored pattern @returns {boolean} */
function isRedosProne(source) {
  return hasDanger(parse(source, 0, false)[0]);
}
