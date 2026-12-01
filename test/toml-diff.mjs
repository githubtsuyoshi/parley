// Hardening P1 r6: differential test of lib/toml-keys.mjs against Python's
// tomllib (TOML 1.0). The direction that matters for billing safety: every
// text Parley ACCEPTS must also be valid TOML to tomllib, with exactly the
// same key paths. (Parley refusing a text tomllib accepts is allowed: that
// only stops a seat, never lets an unchecked setting through.)
// Skipped when no Python 3.11+ is on PATH.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { tomlKeyPaths, TomlSyntaxError } from "../lib/toml-keys.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function findPython() {
  for (const cmd of [["python3"], ["python"], ["py", "-3"]]) {
    const r = spawnSync(cmd[0], [...cmd.slice(1), "-c", "import tomllib"], { encoding: "utf8", windowsHide: true });
    if (r.status === 0) return cmd;
  }
  return null;
}

export const SEEDS = [
  'model = "gpt-5"\napproval_policy = "on-request"\n',
  '[windows]\nsandbox = "elevated"\n[sandbox_workspace_write]\nwritable_roots = [\n  "C:\\\\Users\\\\x",  # c\n  \'D:\\data\',\n]\nnetwork_access = false\n',
  '[projects."C:\\\\Users\\\\me\\\\work"]\ntrust_level = "trusted"\n',
  '[mcp_servers.docs]\ncommand = "npx"\nargs = ["-y", \'pkg\']\nenv = { TOKEN_NAME = "x", nested = { deep = 1 } }\n',
  '[fruit]\napple.color = "red"\napple.taste.sweet = true\n[fruit.apple.texture]\nsmooth = true\n',
  '[[mcp.list]]\na = 1\n[[mcp.list]]\na = 2\nb.c = -0.5\n[a.b.c]\n[a]\nh = 0xDEAD_beef\nf = 6.02e23\n',
  's = """a \\"quoted\\" \\\n    end"""\ns2 = """x\\""""\nl = \'\'\'it\'s\'\'\'\ne = "\\u00e9"\n',
  '"na\\u006De" = 1\n\'lit.key\' = 2\n"" = 3\nx = [ { k = 1 }, { k = 2 } ]\n',
  'n = +1_000\no = 0o17\nb = 0b1010\ni = -inf\nz = 0\nfl = 1e-05\n',
  // header order matters: arrays of tables vs. sub-tables (P1 r6 review)
  '[[srv]]\nname = "a"\n[srv.env]\nk = 1\n[[srv]]\nname = "b"\n[srv.env]\nk = 2\n[[srv.port]]\nn = 1\n',
  '[tools.web]\non = true\n[tools]\nx = 1\n[[hooks]]\ncmd = "x"\n',
];
// Characters a mutation may insert: TOML punctuation and lookalikes.
const ALPHABET = ['"', "'", "=", ".", ",", "[", "]", "{", "}", "#", "\\", "u", "U", "0", "1", "_", "-", "+", "e",
  " ", "\t", "\n", "\r", ":", "x", "\u0001", "\u00e9", "T", "Z", "a"];

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

export function corpus(count = 4000, seed = 20261130) {
  const r = rng(seed);
  const out = [...SEEDS];
  while (out.length < count) {
    let t = SEEDS[Math.floor(r() * SEEDS.length)];
    const edits = 1 + Math.floor(r() * 3);
    for (let e = 0; e < edits; e++) {
      const at = Math.floor(r() * (t.length + 1));
      const op = r();
      if (op < 0.45) t = t.slice(0, at) + ALPHABET[Math.floor(r() * ALPHABET.length)] + t.slice(at);
      else if (op < 0.8) t = t.slice(0, at) + t.slice(at + 1);
      else { // duplicate a line: provokes "defined twice"
        const lines = t.split("\n"); const k = Math.floor(r() * lines.length);
        lines.splice(k, 0, lines[k]); t = lines.join("\n");
      }
    }
    out.push(t);
  }
  return out;
}

export function compare(python, texts) {
  const r = spawnSync(python[0], [...python.slice(1), path.join(HERE, "toml-diff.py")],
    { input: JSON.stringify(texts), encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" } });
  if (r.status !== 0) throw new Error(`toml-diff.py failed: ${r.stderr}`);
  const theirs = JSON.parse(r.stdout);
  const problems = [];
  let accepted = 0, refused = 0;
  texts.forEach((text, i) => {
    let ours;
    try { ours = [...new Set(tomlKeyPaths(text).map((p) => JSON.stringify(p)))].sort(); }
    catch (e) { if (!(e instanceof TomlSyntaxError)) throw e; refused++; return; }
    accepted++;
    if (theirs[i] === null) problems.push({ text, why: "Parley accepts, tomllib rejects" });
    else if (JSON.stringify(ours) !== JSON.stringify([...theirs[i]].sort())) problems.push({ text, why: "key paths differ", ours, theirs: theirs[i] });
  });
  return { problems, accepted, refused };
}
