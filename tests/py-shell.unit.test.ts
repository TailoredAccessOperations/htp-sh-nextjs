import "../public/js/py-shell.js";

type RunResult = { output: string; error: string | null; exit?: number };
type Engine = {
  run(src: string, filename?: string, opts?: { repl?: boolean }): RunResult;
  isComplete(src: string): boolean;
  reset(): void;
  names(prefix: string): string[];
  rt: { modules: Map<string, { dict: Map<string, unknown> }> };
};

const createPython = (globalThis as unknown as { HTPPyShell: { createPython: () => Engine } }).HTPPyShell.createPython;

function run(src: string, opts?: { repl?: boolean; file?: string }) {
  const py = createPython();
  return py.run(src, opts?.file || "<stdin>", { repl: !!opts?.repl });
}

describe("py-shell", () => {
  it("does arithmetic, python modulo, and returns operands from or", () => {
    const r = run("print(2 + 2)\nprint((-1) % 3)\nprint(True + 1)\nprint(0 or 5)\n");
    expect(r.error).toBeNull();
    expect(r.output).toBe("4\n2\n2\n5\n");
  });

  it("slices strings and formats f-strings", () => {
    const r = run('s = "abcdef"\nprint(s[:3], s[-2:], s.startswith(("ab", "z")))\nprint(f"{s[:2]} {1/2:.1f}")\nprint(f"a {1}" "b")\n');
    expect(r.error).toBeNull();
    expect(r.output).toBe("abc ef True\nab 0.5\na 1b\n");
  });

  it("builds dicts, comprehensions, and closures", () => {
    const r = run(`
d = dict.fromkeys(["a", "b"], 1)
print(sorted(d))
xs = [i * i for i in range(4) if i != 2]
print(xs)
def make():
    n = 1
    def inc():
        return n + 1
    return inc
print(make()())
for obj in [1] if False else [7, 8]:
    print(obj)
`);
    expect(r.error).toBeNull();
    expect(r.output).toContain("['a', 'b']");
    expect(r.output).toContain("[0, 1, 9]");
    expect(r.output).toContain("\n2\n");
    expect(r.output.endsWith("7\n8\n")).toBe(true);
  });

  it("defines classes and keeps for-else off after break", () => {
    const r = run(`
class Box:
    def __init__(self, n):
        self.n = n
    def get(self):
        return self.n
print(Box(9).get())
n = 0
for i in range(5):
    if i == 3:
        break
    n += i
else:
    n = -1
print(n)
try:
    x = 1 / 0
except ZeroDivisionError:
    print("z")
print(next((i for i in range(4) if i > 1), None))
`);
    expect(r.error).toBeNull();
    expect(r.output).toBe("9\n3\nz\n2\n");
  });

  it("imports the sandbox stdlib and refuses the network", () => {
    const fetches: unknown[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = ((...args: unknown[]) => {
      fetches.push(args[0]);
      throw new Error("fetch called");
    }) as typeof fetch;
    try {
      const r = run(`
import math, json, re, hashlib, html
from urllib.parse import urlparse, urljoin
import requests
print(math.sqrt(9))
print(json.loads('{"a": 1}')["a"])
print(bool(re.search(r"a+", "xxaaa")))
print(hashlib.sha256(b"abc").hexdigest()[:8])
print(html.unescape("&amp;&lt;"))
u = urlparse("https://example.com/a?b=1#f")
print(u.hostname, u.path)
print(urljoin("https://example.com/a/b", "../c"))
try:
    requests.get("https://example.invalid/")
    print("opened")
except requests.RequestException:
    print("blocked")
b = b"\\xff\\xd8\\xff"
print(b[0], b[:2] == b"\\xff\\xd8")
`);
      expect(r.error).toBeNull();
      expect(r.output.startsWith("3\n1\nTrue\nba7816bf\n&<\nexample.com /a\n")).toBe(true);
      expect(r.output).toContain("blocked\n");
      expect(r.output).toContain("255 True\n");
      expect(fetches).toEqual([]);
    } finally {
      globalThis.fetch = orig;
    }
  });

  it("writes an in-memory file and runs a thread pool on the caller", () => {
    const r = run(`
import os
from concurrent.futures import ThreadPoolExecutor, as_completed
os.makedirs("./downloads", exist_ok=True)
with open("./downloads/a.txt", "w", encoding="utf-8") as f:
    f.write("hi\\n")
with open("./downloads/a.txt") as f:
    print(f.read())
print(os.path.isfile("./downloads/a.txt"))
def double(n):
    return n * 2
with ThreadPoolExecutor(max_workers=2) as ex:
    futs = {ex.submit(double, n): n for n in range(3)}
    total = 0
    for fut in as_completed(futs):
        total += fut.result()
print(total)
`);
    expect(r.error).toBeNull();
    expect(r.output).toBe("hi\n\nTrue\n6\n");
  });

  it("parses argparse flags into the namespace", () => {
    const r = run(`
import argparse, sys
sys.argv = ["t.py", "-u", "https://example.invalid/x", "-H", "A: 1", "-H", "B: 2", "-w", "3"]
ap = argparse.ArgumentParser(prog="t.py")
ap.add_argument("-u", "--url", required=True)
ap.add_argument("-w", "--workers", type=int, default=6)
ap.add_argument("-H", "--header", action="append", default=[])
ap.add_argument("--dry-run", action="store_true")
ns = ap.parse_args()
print(ns.url)
print(ns.workers)
print(len(ns.header))
print(ns.dry_run)
`);
    expect(r.error).toBeNull();
    expect(r.output).toBe("https://example.invalid/x\n3\n2\nFalse\n");
  });

  it("treats an open block as incomplete and echoes only in the repl", () => {
    const py = createPython();
    expect(py.isComplete("def f():")).toBe(false);
    expect(py.isComplete("def f():\n    return 1\n")).toBe(true);
    expect(py.run("1+1\n", "<stdin>", { repl: true }).output).toBe("2\n");
    expect(py.run("1+1\n", "f.py", { repl: false }).output).toBe("");
    expect(py.run("print(__name__)\n", "f.py").output).toBe("__main__\n");
  });

  it("runs the editor starter", () => {
    const r = run(`# htp.sh python3 — run, or type at the prompt
def greet(name="carrier"):
    return f"hello, {name}"

for n in range(3):
    print(n, greet("htp"))
`);
    expect(r.error).toBeNull();
    expect(r.output).toBe("0 hello, htp\n1 hello, htp\n2 hello, htp\n");
  });
});
