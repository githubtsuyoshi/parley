// Hardening P1 (review r3): read the KEYS of a Codex config.toml, not its text.
//
// Parley has no dependencies, so this is a small, strict reader for the TOML
// that Codex configs use: comments, [table] and [[array]] headers, dotted
// keys (bare, "basic" or 'literal'), and values that are strings (all four
// kinds, multi-line included), numbers, dates, booleans, arrays and inline
// tables, possibly spanning lines. It returns every key path it finds,
// including keys inside inline tables. Anything it does not recognise is a
// syntax error -- the caller treats that as "cannot confirm", never as safe.
//
// It does not build values; it only has to be sure which keys are set.

export class TomlSyntaxError extends Error {}

const BARE = /^[A-Za-z0-9_-]+/;

function readKey(src, i) {
  // One key segment at src[i]; returns [segment, nextIndex].
  if (src[i] === '"') {
    let out = "";
    i++;
    while (i < src.length && src[i] !== '"') {
      if (src[i] === "\\") {
        const n = src[i + 1];
        if (n === undefined || n === "\n") throw new TomlSyntaxError("bad escape in key");
        out += n === "\\" || n === '"' ? n : "\\" + n;
        i += 2;
      } else {
        if (src[i] === "\n") throw new TomlSyntaxError("newline in key");
        out += src[i++];
      }
    }
    if (src[i] !== '"') throw new TomlSyntaxError("unterminated key");
    return [out, i + 1];
  }
  if (src[i] === "'") {
    const end = src.indexOf("'", i + 1);
    if (end < 0 || src.slice(i + 1, end).includes("\n")) throw new TomlSyntaxError("unterminated key");
    return [src.slice(i + 1, end), end + 1];
  }
  const m = BARE.exec(src.slice(i));
  if (!m) throw new TomlSyntaxError("bad key");
  return [m[0], i + m[0].length];
}

function skipSpaces(src, i) {
  while (src[i] === " " || src[i] === "\t") i++;
  return i;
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

// Skip a string starting at src[i]; returns the index after it.
function skipString(src, i) {
  const q = src[i];
  const triple = src.startsWith(q.repeat(3), i);
  if (triple) {
    const end = src.indexOf(q.repeat(3), i + 3);
    if (end < 0) throw new TomlSyntaxError("unterminated multi-line string");
    let j = end + 3;
    while (src[j] === q && j < end + 5) j++; // up to two extra quotes may close it
    if (q === '"') {
      // escapes inside basic multi-line strings
      for (let k = i + 3; k < end; k++) if (src[k] === "\\") k++;
    }
    return j;
  }
  let j = i + 1;
  while (j < src.length && src[j] !== q) {
    if (src[j] === "\n") throw new TomlSyntaxError("newline in string");
    if (q === '"' && src[j] === "\\") j++;
    j++;
  }
  if (src[j] !== q) throw new TomlSyntaxError("unterminated string");
  return j + 1;
}

// Read one value at src[i]; collects keys of inline tables under `prefix`.
// Returns the index after the value.
function readValue(src, i, prefix, keys) {
  i = skipSpaces(src, i);
  const c = src[i];
  if (c === '"' || c === "'") return skipString(src, i);
  if (c === "[") {
    i++;
    for (;;) {
      i = skipWsCommentsNewlines(src, i);
      if (src[i] === "]") return i + 1;
      i = readValue(src, i, prefix, keys);
      i = skipWsCommentsNewlines(src, i);
      if (src[i] === ",") { i++; continue; }
      if (src[i] === "]") return i + 1;
      throw new TomlSyntaxError("bad array");
    }
  }
  if (c === "{") {
    i = skipSpaces(src, i + 1);
    if (src[i] === "}") return i + 1;
    for (;;) {
      let parts;
      [parts, i] = readDottedKey(src, i);
      keys.push([...prefix, ...parts]);
      if (src[i] !== "=") throw new TomlSyntaxError("bad inline table");
      i = readValue(src, i + 1, [...prefix, ...parts], keys);
      i = skipSpaces(src, i);
      if (src[i] === ",") { i = skipSpaces(src, i + 1); continue; }
      if (src[i] === "}") return i + 1;
      throw new TomlSyntaxError("bad inline table");
    }
  }
  const m = /^[A-Za-z0-9+\-_.:]+(?: [0-9:.+\-Z]+)?/.exec(src.slice(i));
  if (!m) throw new TomlSyntaxError("bad value");
  const tok = m[0];
  if (!/^(true|false|[+-]?(inf|nan)|[+-]?[0-9][0-9_]*(\.[0-9_]+)?([eE][+-]?[0-9_]+)?|0x[0-9A-Fa-f_]+|0o[0-7_]+|0b[01_]+|\d{4}-\d{2}-\d{2}([Tt ][0-9:.]+)?(Z|[+-]\d{2}:\d{2})?|\d{2}:\d{2}(:\d{2}(\.\d+)?)?)$/.test(tok)) {
    throw new TomlSyntaxError("bad value");
  }
  return i + tok.length;
}

function skipWsCommentsNewlines(src, i) {
  for (;;) {
    while (src[i] === " " || src[i] === "\t" || src[i] === "\n" || src[i] === "\r") i++;
    if (src[i] === "#") { while (i < src.length && src[i] !== "\n") i++; continue; }
    return i;
  }
}

function endOfLine(src, i) {
  i = skipSpaces(src, i);
  if (src[i] === "\r") i++;
  if (src[i] === "#") { while (i < src.length && src[i] !== "\n") i++; }
  if (i < src.length && src[i] !== "\n") throw new TomlSyntaxError("unexpected text after value");
  return i;
}

// Every key path set in `text`, e.g. [["model"], ["projects", "C:\\x", "trust_level"]].
export function tomlKeyPaths(text) {
  const src = String(text).replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const keys = [];
  let table = [];
  let i = 0;
  while (i < src.length) {
    i = skipWsCommentsNewlines(src, i);
    if (i >= src.length) break;
    if (src[i] === "[") {
      const arrayTable = src[i + 1] === "[";
      let parts;
      [parts, i] = readDottedKey(src, i + (arrayTable ? 2 : 1));
      if (src[i] !== "]" || (arrayTable && src[i + 1] !== "]")) throw new TomlSyntaxError("bad table header");
      i += arrayTable ? 2 : 1;
      i = endOfLine(src, i);
      table = parts;
      keys.push(parts);
      continue;
    }
    let parts;
    [parts, i] = readDottedKey(src, i);
    if (src[i] !== "=") throw new TomlSyntaxError("expected =");
    keys.push([...table, ...parts]);
    i = readValue(src, i + 1, [...table, ...parts], keys);
    i = endOfLine(src, i);
  }
  return keys;
}
