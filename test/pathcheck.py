"""Compare Python and TypeScript root/project validation on the same synthetic home tree.

usage: pathcheck.py <repo> [typescript package root]
Prints `cases=N mismatched=M`; mismatches list the function, inputs (relative to the temp home) and both results.
"""
import json, os, subprocess, sys, tempfile
from pathlib import Path

repo = Path(sys.argv[1]).resolve()
ts_root = Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else repo
work = Path(tempfile.mkdtemp(prefix="pathcheck-")).resolve()
home = work / "home" / "user"
for d in (".codex/x", ".claude", "Documents/notes/sub", "Documents/other", ".secretary-memory/inner", "proj/sub/deep",
          "data/inner", "other/place", "wrap/proj2/sub", "realdir/child"):
    (home / d).mkdir(parents=True)
(home / "file.txt").write_text("x")
(home / "link-data").symlink_to(home / "data")
(home / "link-proj").symlink_to(home / "proj")
(home / "linkparent").symlink_to(home / "realdir")
(home / "dangling").symlink_to(home / "missing-target")
(work / "outside" / "data").mkdir(parents=True)
(work / "outside" / "proj").mkdir(parents=True)

H = str(home)
roots = ["/", H, str(home.parent), f"{H}/Documents", f"{H}/Documents/other", f"{H}/.codex", f"{H}/.codex/x", f"{H}/.codex/new",
         f"{H}/.claude", f"{H}/.claude/new", f"{H}/Documents/notes", f"{H}/Documents/notes/sub", f"{H}/.secretary-memory",
         f"{H}/.secretary-memory/inner", f"{H}/.secretary-memory/new", f"{H}/proj", f"{H}/proj/sub", f"{H}/proj/new", f"{H}/data",
         f"{H}/data/inner", f"{H}/data/new", f"{H}/new", f"{H}/new/deeper", f"{H}/link-data", f"{H}/link-data/inner",
         f"{H}/linkparent/child", f"{H}/linkparent/new", f"{H}/dangling", f"{H}/file.txt", f"{H}/file.txt/x", f"{H}/wrap",
         f"{H}/wrap/proj2", f"{H}/data/../data", f"{H}/data/", f"{H}/./data", "~/data", "~/.secretary-memory", "~", "data", "",
         f"{work}/outside/data", f"{work}/outside", str(work), f"{H}/other/place", f"{H}/proj/../data", f"{H}/DATA", "~nouser/data"]
projects = [f"{H}/proj", f"{H}/proj/sub", f"{H}/proj/missing", f"{H}/file.txt", f"{H}/link-proj", f"{H}/linkparent/child",
            f"{H}/wrap/proj2", f"{H}/data", H, "/", "~/proj", "proj", "", f"{work}/outside/proj", f"{H}/proj/", f"{H}/dangling",
            f"{H}/.secretary-memory", f"{H}/proj/sub/.."]
cases = [(fn, r, p) for fn in ("pilot", "production") for r in roots for p in projects]
cases += [(fn, None, f"{H}/proj") for fn in ("pilot", "production")] + [(fn, f"{H}/data", None) for fn in ("pilot", "production")]

PY = r'''
import json, os, sys
sys.path.insert(0, sys.argv[1])
os.chdir(sys.argv[2])
import secretary_hooks as h
out = []
for fn, root, project in json.load(sys.stdin):
    f = h.validate_pilot_paths if fn == "pilot" else h.validate_production_paths
    try:
        a, b = f(root, project)
        out.append(["ok", str(a), str(b)])
    except h.PilotError as e:
        out.append(["PilotError", str(e)])
    except Exception as e:
        out.append([type(e).__name__, str(e)])
print(json.dumps(out))
'''
TS = r'''
import { readFileSync } from "node:fs";
process.chdir(process.argv[3]);
const h = await import(process.argv[2] + "/dist/src/secretary_hooks.js");
const out = [];
for (const [fn, root, project] of JSON.parse(readFileSync(0, "utf8"))) {
  const f = fn === "pilot" ? h.validatePilotPaths : h.validateProductionPaths;
  try {
    const [a, b] = f(root ?? undefined, project ?? undefined);
    out.push(["ok", a, b]);
  } catch (e) {
    out.push([e instanceof h.PilotError ? "PilotError" : e.constructor.name, e.message]);
  }
}
console.log(JSON.stringify(out));
'''
env = {**os.environ, "HOME": H, "UV_CACHE_DIR": str(repo / ".takt/uv-cache")}
env.pop("SECRETARY_MEMORY_DIR", None)
env.pop("SECRETARY_MEMORY_CHILD", None)
uv_env = {**env, "HOME": os.environ["HOME"]}  # uv itself needs the real home to find the interpreter
py_cmd = subprocess.run(["uv", "run", "--offline", "--project", str(repo), "--python", "3.14.9", "python", "-c",
                         "import sys; print(sys.executable)"], capture_output=True, text=True, env=uv_env, check=True).stdout.strip()
ts_script = work / "ts.mjs"
ts_script.write_text(TS)
payload = json.dumps(cases)
py = subprocess.run([py_cmd, "-c", PY, str(repo), H], input=payload, capture_output=True, text=True, env=env)
ts = subprocess.run(["node", str(ts_script), str(ts_root), H], input=payload, capture_output=True, text=True, env=env)
if py.returncode or ts.returncode:
    print("runner failed", py.returncode, py.stderr[-500:], ts.returncode, ts.stderr[-500:])
    sys.exit(2)
a, b = json.loads(py.stdout), json.loads(ts.stdout)
bad = 0
short = lambda v: None if v is None else v.replace(H, "~H").replace(str(work), "~W")
for (fn, r, p), x, y in zip(cases, a, b):
    # Only a library error's wording may differ; acceptance, returned paths and PilotError wording must match.
    same = x == y or (x[0] == y[0] and x[0] not in {"ok", "PilotError"})
    if not same:
        bad += 1
        if bad <= 25:
            print(f"{fn} root={short(r)!r} project={short(p)!r}\n   py={[short(v) for v in x]}\n   ts={[short(v) for v in y]}")
kinds = {}
for x in a:
    key = x[0] if x[0] != "PilotError" else x[1]
    kinds[key] = kinds.get(key, 0) + 1
print("python outcomes:", json.dumps(kinds, ensure_ascii=False, sort_keys=True))
accept = sum((x[0] == "ok") != (y[0] == "ok") for x, y in zip(a, b))
loose = sum(x[0] != "ok" and y[0] == "ok" for x, y in zip(a, b))
paths = sum(x[0] == "ok" and y[0] == "ok" and x != y for x, y in zip(a, b))
print(f"accept/reject differs={accept} (typescript accepts what python rejects={loose}) | both accept, different paths={paths}")
print(f"cases={len(cases)} mismatched={bad}")
