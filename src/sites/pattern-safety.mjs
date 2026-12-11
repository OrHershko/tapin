/**
 * Source-level and runtime safety checks for site-file regexes (PLAN §5.2).
 *
 * Invariants this module protects: site patterns may not use lookahead/lookbehind or
 * backreferences (detected on the source text with a tokenizer that skips escapes and
 * character classes), and every compiled pattern must finish a deterministic ReDoS probe
 * inside `node:vm` with a hard timeout against 253-character adversarial hostnames.
 */

import vm from "node:vm";

const PROBE_TIMEOUT_MS = 50;
/**
 * Second-chance budget. The base budget is tight on purpose (it catches exponential patterns
 * quickly), but `node:vm`'s timeout measures wall time, so a loaded machine can make a linear
 * pattern exceed it. A catastrophic pattern needs many seconds even on an idle machine, so a
 * retry at this budget cannot rescue one.
 */
const PROBE_RETRY_TIMEOUT_MS = 2000;
const PROBE_LENGTH = 253;

/** @typedef {object} Quant @property {number} min @property {number | null} max (null = unbounded) */
/**
 * Regex parse-tree node (all fields always present so tsc narrows on `type`).
 * @typedef {object} ReNode
 * @property {"seq"|"alt"|"group"|"atom"|"class"} type @property {Quant|null} quant
 * @property {ReNode[]} children (seq/alt) @property {ReNode|null} body (group)
 * @property {string} ch @property {boolean} escaped @property {boolean} negated @property {Set<string>} chars @property {boolean} overlapAll
 */
/** @typedef {object} ClassInfo @property {boolean} negated @property {Set<string>} chars @property {boolean} overlapAll */

/**
 * Index of the `]` closing the class that starts at `i` (escaped characters skipped).
 * @param {string} s @param {number} i index of "[" @returns {number} index of "]" (or last index)
 */
function classEnd(s, i) {
  let j = i + 1;
  if (s[j] === "^") j += 1;
  while (j < s.length && s[j] !== "]") {
    if (s[j] === "\\") j += 1;
    j += 1;
  }
  return Math.min(j, s.length - 1);
}

/**
 * @param {string} source regex source
 * @returns {boolean} true when an unescaped backreference appears outside a character class
 */
function hasBackreference(source) {
  for (let i = 0; i < source.length; i += 1) {
    const c = source[i];
    if (c === "[") {
      i = classEnd(source, i);
      continue;
    }
    if (c !== "\\") continue;
    const escaped = source[i + 1] ?? "";
    if (escaped >= "1" && escaped <= "9") return true;
    if (escaped === "k" && source[i + 2] === "<") return true;
    i += 1;
  }
  return false;
}

/**
 * @param {string} source regex source
 * @returns {boolean} true when an unescaped lookahead/lookbehind appears outside a class
 */
function hasLookaround(source) {
  for (let i = 0; i < source.length; i += 1) {
    const c = source[i];
    if (c === "[") {
      i = classEnd(source, i);
      continue;
    }
    if (c === "\\") {
      i += 1;
      continue;
    }
    if (c !== "(" || source[i + 1] !== "?") continue;
    const next = source[i + 2];
    if (next === "=" || next === "!") return true;
    if (next === "<" && (source[i + 3] === "=" || source[i + 3] === "!")) return true;
  }
  return false;
}

/**
 * Find a banned construct in the source text. Escaped characters and character classes are
 * skipped, so `\(?=` and `[(?=]` are not false positives.
 * @param {string} source anchored regex source
 * @returns {"lookahead/lookbehind" | "backreferences" | null}
 */
export function findUnsupportedConstruct(source) {
  if (hasBackreference(source)) return "backreferences";
  if (hasLookaround(source)) return "lookahead/lookbehind";
  return null;
}

/** @param {string} s @param {number} n @returns {string} repeat/truncate `s` to exactly n chars */
function padTo(s, n) {
  if (s.length === 0) return "a".repeat(n);
  return s.repeat(Math.ceil(n / s.length)).slice(0, n);
}

/** @param {string} source @returns {string} chars from the pattern's longest literal run */
function ownLabelRun(source) {
  let longest = "";
  let run = "";
  for (let i = 0; i < source.length; i += 1) {
    const c = source[i];
    if (c === "\\") {
      i += 1;
      run = "";
    } else if (c === "[") {
      i = classEnd(source, i);
      run = "";
    } else if (/[a-z0-9-]/.test(c)) {
      run += c;
      if (run.length > longest.length) longest = run;
    } else {
      run = "";
    }
  }
  return padTo(longest, PROBE_LENGTH);
}

/**
 * The deterministic adversarial corpus: five runs, each exactly 253 characters, plus the
 * same runs ending in a non-matching `!`.
 * @param {string} source anchored regex source
 * @returns {string[]}
 */
function probeInputs(source) {
  const bases = [
    "a".repeat(PROBE_LENGTH),
    "a-".repeat(126) + "a",
    "a.".repeat(126) + "a",
    "0".repeat(PROBE_LENGTH),
    ownLabelRun(source),
  ];
  return [...bases, ...bases.map((s) => s.slice(0, PROBE_LENGTH - 1) + "!")];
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
export function isRedosProne(source) {
  return hasDanger(parse(source, 0, false)[0]);
}

/**
 * Run the pattern over every probe input inside one `node:vm` context. A timeout means the
 * pattern backtracked catastrophically; other sandbox errors are programming errors and are
 * rethrown.
 *
 * The budget is retried: a loaded machine can make a safe pattern exceed the base budget (the vm
 * timeout counts wall time; under heavy load `^(?:[a-z0-9-]+\.)*example\.com$`, which is linear,
 * was observed timing out). One retry at a larger budget keeps the check meaningful — a
 * catastrophic pattern needs far more than that even on an idle machine — without turning
 * machine load into a rejection. Both attempts are bounded, so an exponential pattern cannot
 * hang the process.
 * @param {RegExp} re compiled pattern
 * @param {string} source anchored regex source
 * @returns {boolean} true when the whole corpus finishes inside the time budget
 */
export function survivesRedosProbe(re, source) {
  const inputs = probeInputs(source);
  return (
    probeWithin(re, inputs, PROBE_TIMEOUT_MS) || probeWithin(re, inputs, PROBE_RETRY_TIMEOUT_MS)
  );
}

/**
 * @param {RegExp} re
 * @param {string[]} inputs
 * @param {number} timeoutMs
 * @returns {boolean} true when the corpus finished inside `timeoutMs`
 */
function probeWithin(re, inputs, timeoutMs) {
  try {
    vm.runInNewContext(
      "for (const input of inputs) re.test(input)",
      { re, inputs },
      { timeout: timeoutMs },
    );
  } catch (e) {
    // Errors thrown by a different vm realm are not instances of this realm's Error.
    const message = e && typeof e === "object" && "message" in e ? String(e.message) : "";
    if (message.includes("timed out")) return false;
    throw e;
  }
  return true;
}
