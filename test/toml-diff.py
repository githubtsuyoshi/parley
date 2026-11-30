# Differential check for lib/toml-keys.mjs (hardening P1 r6).
# stdin: JSON list of TOML texts. stdout: JSON list; each item is null when
# tomllib rejects the text, else the sorted list of every key path it sets.
import json, sys, tomllib

def walk(obj, prefix, out):
    if isinstance(obj, dict):
        for k, v in obj.items():
            p = prefix + [k]
            out.add(json.dumps(p, separators=(",", ":"), ensure_ascii=False))
            walk(v, p, out)
    elif isinstance(obj, list):
        for v in obj:
            walk(v, prefix, out)

res = []
for text in json.load(sys.stdin):
    try:
        data = tomllib.loads(text)
    except Exception:
        res.append(None)
        continue
    out = set()
    walk(data, [], out)
    res.append(sorted(out))
json.dump(res, sys.stdout)
