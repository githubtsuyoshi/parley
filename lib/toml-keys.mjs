// Hardening P1: read the KEYS of a Codex config.toml, not its text.
//
// Parley has no dependencies, so this is a small, strict reader for a stated
// SUBSET of TOML 1.0 (https://toml.io/en/v1.0.0). It only has to answer one
// question exactly as Codex would: which key paths does this file set?
//
// Supported, read exactly as TOML 1.0 defines them:
//   - comments; [table] and [[array-of-tables]] headers;
//   - keys: bare, "basic" (every TOML escape decoded, \uXXXX and \UXXXXXXXX
//     included) and 'literal', joined into dotted keys;
//   - values: the four string kinds, integers (decimal, 0x, 0o, 0b) within
//     the signed 64-bit range, floats, booleans, arrays and inline tables
//     (their keys are reported too), possibly spanning lines.
// NOT supported, refused on sight (Codex configs have no use for them, and a
// reader that half-checks them could call a file valid that Codex rejects):
//   - dates and times of any kind (offset/local date-time, date, time).
// Enforced, because TOML 1.0 makes them invalid: a key or table defined twice,
// a value extended by a later key or header, leading zeros, misplaced "_",
// unknown escapes, control characters in strings, unterminated anything.
//
// Anything outside this is a TomlSyntaxError. The caller treats that as
// "cannot confirm" and refuses to launch -- never as safe.

export class TomlSyntaxError extends Error {}

const fail = (msg) => { throw new TomlSyntaxError(msg); };
const BARE = /^[A-Za-z0-9_-]+/;
const SIMPLE_ESCAPES = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };
// Control characters TOML forbids in strings (tab is allowed).
const isControl = (c) => { const n = c.charCodeAt(0); return (n < 0x20 && c !== "\t") || n === 0x7f; };

function skipSpaces(src, i) {
  while (src[i] === " " || src[i] === "\t") i++;
  return i;
}
function skipWsCommentsNewlines(src, i) {
  for (;;) {
    while (src[i] === " " || src[i] === "\t" || src[i] === "\n") i++;
    if (src[i] === "#") { i = skipComment(src, i); continue; }
    return i;
  }
}
function skipComment(src, i) {
  while (i < src.length && src[i] !== "\n") {
    if (isControl(src[i])) fail("control character in comment");
    i++;
  }
  return i;
}

// Decode one escape at src[i] (the char after "\"); returns [text, next].
function readEscape(src, i) {
  const c = src[i];
  if (c in SIMPLE_ESCAPES) return [SIMPLE_ESCAPES[c], i + 1];
  if (c === "u" || c === "U") {
    const len = c === "u" ? 4 : 8;
    const hex = src.slice(i + 1, i + 1 + len);
    if (!new RegExp(`^[0-9A-Fa-f]{${len}}$`).test(hex)) fail("bad unicode escape");
    const cp = parseInt(hex, 16);
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) fail("escape is not a Unicode scalar value");
    return [String.fromCodePoint(cp), i + 1 + len];
  }
  return fail("unknown escape");
}

// A basic string at src[i] ('"' or '"""'); returns [decoded, next].
function readBasic(src, i) {
  const multi = src.startsWith('"""', i);
  i += multi ? 3 : 1;
  if (multi && src[i] === "\n") i++; // a newline right after """ is trimmed
  let out = "";
  for (;;) {
    if (i >= src.length) fail("unterminated string");
    const c = src[i];
    if (multi && src.startsWith('"""', i)) {
      let j = i + 3, extra = 0;
      while (src[j] === '"' && extra < 2) { j++; extra++; } // up to two quotes may end the content
      return [out + '"'.repeat(extra), j];
    }
    if (!multi && c === '"') return [out, i + 1];
    if (c === "\\") {
      if (multi) {
        // line-ending backslash: trims the newline and following whitespace
        let j = skipSpaces(src, i + 1);
        if (src[j] === "\n") {
          while (src[j] === " " || src[j] === "\t" || src[j] === "\n") j++;
          i = j;
          continue;
        }
      }
      const [t, n] = readEscape(src, i + 1);
      out += t; i = n; continue;
    }
    if (c === "\n") { if (!multi) fail("newline in string"); out += c; i++; continue; }
    if (isControl(c)) fail("control character in string");
    out += c; i++;
  }
}

// A literal string at src[i] ("'" or "'''"); returns [text, next].
function readLiteral(src, i) {
  const multi = src.startsWith("'''", i);
  i += multi ? 3 : 1;
  if (multi && src[i] === "\n") i++;
  const close = multi ? "'''" : "'";
  const end = src.indexOf(close, i);
  if (end < 0) fail("unterminated string");
  let j = end + close.length, extra = 0;
  if (multi) while (src[j] === "'" && extra < 2) { j++; extra++; }
  const text = src.slice(i, end) + "'".repeat(extra);
  for (const c of text) {
    if (c === "\n" && !multi) fail("newline in string");
    if (c !== "\n" && isControl(c)) fail("control character in string");
  }
  return [text, j];
}

// One key segment at src[i]; returns [segment, next].
function readKey(src, i) {
  if (src[i] === '"') {
    if (src.startsWith('"""', i)) fail("multi-line string as key");
    return readBasic(src, i);
  }
  if (src[i] === "'") {
    if (src.startsWith("'''", i)) fail("multi-line string as key");
    return readLiteral(src, i);
  }
  const m = BARE.exec(src.slice(i));
  if (!m) fail("bad key");
  return [m[0], i + m[0].length];
}

function readDottedKey(src, i) {
  const parts = [];
  for (;;) {
    i = skipSpaces(src, i);
    let part;
    [part, i] = readKey(src, i);
    parts.push(part);
    i = skipSpaces(src, i);
    if (src[i] !== ".") return [parts, i];
    i++;
  }
}

const D = "[0-9](?:_?[0-9])*";
const SCALAR = new RegExp("^(?:" + [
  "true", "false",
  "[+-]?(?:inf|nan)",
  `[+-]?(?:0|[1-9](?:_?[0-9])*)(?:\\.${D})?(?:[eE][+-]?${D})?`, // ints and floats, no leading zeros
  "0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*", "0o[0-7](?:_?[0-7])*", "0b[01](?:_?[01])*",
].join("|") + ")$");
// Anything shaped like a date or time: refused as unsupported (see above).
const DATE_OR_TIME = /^\d{4}-\d{2}-\d{2}|^\d{2}:\d{2}/;
const I64_MAX = 2n ** 63n - 1n;
function checkIntegerRange(tok) {
  if (/[.eE]|inf|nan|^(true|false)$/.test(tok) && !/^0x/.test(tok)) return;
  const t = tok.replace(/_/g, "");
  const neg = t.startsWith("-");
  const body = t.replace(/^[+-]/, "");
  const n = BigInt(body);
  if (neg ? n > I64_MAX + 1n : n > I64_MAX) fail("integer out of 64-bit range");
}

// Key-path bookkeeping, so a key or table defined twice is an error.
const keyOf = (parts) => JSON.stringify(parts);
class Defs {
  constructor() { this.values = new Set(); this.tables = new Set(); this.implicit = new Set(); this.arrays = new Set(); }
  hasValuePrefix(parts, upTo = parts.length) {
    for (let n = 1; n <= upTo; n++) if (this.values.has(keyOf(parts.slice(0, n)))) return true;
    return false;
  }
  // A dotted key a.b.c = v defines tables a and a.b (implicitly) and value a.b.c.
  value(parts, dottedFrom) {
    const k = keyOf(parts);
    if (this.values.has(k) || this.tables.has(k) || this.implicit.has(k) || this.arrays.has(k)) fail("key defined twice");
    if (this.hasValuePrefix(parts, parts.length - 1)) fail("key extends a value");
    for (let n = dottedFrom + 1; n < parts.length; n++) {
      const t = keyOf(parts.slice(0, n));
      if (this.tables.has(t) && n > dottedFrom) fail("dotted key reopens a table");
      this.implicit.add(t);
    }
    this.values.add(k);
  }
  table(parts) {
    const k = keyOf(parts);
    if (this.values.has(k) || this.tables.has(k) || this.arrays.has(k) || this.implicit.has(k)) fail("table defined twice");
    if (this.hasValuePrefix(parts, parts.length - 1)) fail("table extends a value");
    this.tables.add(k);
  }
  arrayTable(parts) {
    const k = keyOf(parts);
    if (this.values.has(k) || this.tables.has(k) || this.implicit.has(k)) fail("array of tables over a table");
    if (this.hasValuePrefix(parts, parts.length - 1)) fail("table extends a value");
    const prefix = k.slice(0, -1) + ",";
    if (!this.arrays.has(k)) {
      // First [[a]]: a sub-table [a.b] declared earlier made `a` a table
      // already, which an array of tables cannot overwrite (P1 r6 review).
      for (const set of [this.values, this.tables, this.implicit]) {
        for (const p of set) if (p.startsWith(prefix)) fail("array of tables over a table");
      }
    }
    this.arrays.add(k);
    // A new element starts empty: forget what the previous element defined.
    for (const set of [this.values, this.tables, this.implicit, this.arrays]) {
      for (const p of [...set]) if (p.startsWith(prefix)) set.delete(p);
    }
  }
}

// One value at src[i]. Inline-table keys go to `keys` (as paths under
// `prefix`) and are checked for duplicates within that table.
// Returns the index after the value.
function readValue(src, i, prefix, keys) {
  i = skipSpaces(src, i);
  const c = src[i];
  if (c === '"') return readBasic(src, i)[1];
  if (c === "'") return readLiteral(src, i)[1];
  if (c === "[") {
    i++;
    for (;;) {
      i = skipWsCommentsNewlines(src, i);
      if (src[i] === "]") return i + 1;
      i = readValue(src, i, prefix, keys);
      i = skipWsCommentsNewlines(src, i);
      if (src[i] === ",") { i++; continue; }
      if (src[i] === "]") return i + 1;
      fail("bad array");
    }
  }
  if (c === "{") {
    const local = new Defs();
    i = skipSpaces(src, i + 1);
    if (src[i] === "}") return i + 1;
    for (;;) {
      let parts;
      [parts, i] = readDottedKey(src, i);
      local.value(parts, 0);
      for (let n = 1; n <= parts.length; n++) keys.push([...prefix, ...parts.slice(0, n)]);
      if (src[i] !== "=") fail("bad inline table");
      i = readValue(src, i + 1, [...prefix, ...parts], keys);
      i = skipSpaces(src, i);
      if (src[i] === ",") { i = skipSpaces(src, i + 1); continue; }
      if (src[i] === "}") return i + 1;
      fail("bad inline table");
    }
  }
  const rest = src.slice(i);
  if (DATE_OR_TIME.test(rest)) fail("dates and times are not supported");
  const m = /^[0-9A-Za-z+\-_.]+/.exec(rest);
  if (!m || !SCALAR.test(m[0])) fail("bad value");
  checkIntegerRange(m[0]);
  return i + m[0].length;
}

function endOfLine(src, i) {
  i = skipSpaces(src, i);
  if (src[i] === "#") i = skipComment(src, i);
  if (i < src.length && src[i] !== "\n") fail("unexpected text after value");
  return i;
}

// Every key path set in `text`, e.g. [["model"], ["projects", "C:\\x", "trust_level"]].
// Throws TomlSyntaxError for anything outside the supported, valid subset.
export function tomlKeyPaths(text) {
  let src = String(text);
  if (src.startsWith("\uFEFF")) src = src.slice(1);
  if (/\r(?!\n)/.test(src)) fail("bare carriage return");
  src = src.replace(/\r\n/g, "\n");
  const keys = [];
  const defs = new Defs();
  let table = [];
  let i = 0;
  while (i < src.length) {
    i = skipWsCommentsNewlines(src, i);
    if (i >= src.length) break;
    if (src[i] === "[") {
      const arrayTable = src[i + 1] === "[";
      let parts;
      [parts, i] = readDottedKey(src, i + (arrayTable ? 2 : 1));
      if (src[i] !== "]" || (arrayTable && src[i + 1] !== "]")) fail("bad table header");
      i += arrayTable ? 2 : 1;
      i = endOfLine(src, i);
      if (arrayTable) defs.arrayTable(parts); else defs.table(parts);
      table = parts;
      for (let n = 1; n <= parts.length; n++) keys.push(parts.slice(0, n));
      continue;
    }
    let parts;
    [parts, i] = readDottedKey(src, i);
    if (src[i] !== "=") fail("expected =");
    const full = [...table, ...parts];
    defs.value(full, table.length);
    for (let n = table.length + 1; n <= full.length; n++) keys.push(full.slice(0, n));
    i = readValue(src, i + 1, full, keys);
    i = endOfLine(src, i);
  }
  return keys;
}
