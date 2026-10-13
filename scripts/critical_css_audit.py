#!/usr/bin/env python3
"""Diff computed geometry between first paint and fully-styled, for the
above-the-fold selectors, and emit the CSS needed to close the gap.

The async-CSS pattern (link[media=print] swapped to media=all by
non-blocking-css.js) means the page paints twice: once from the blocking
sheet, once from everything. This tool measures both states in a real browser
and reports, per selector, the declarations that differ. Anything it flags is a
candidate for hoisting into the render-blocking stylesheet.

Usage:
    python scripts/critical_css_audit.py --base http://127.0.0.1:8788 --path /
"""

from __future__ import annotations

import argparse
import json

from selenium import webdriver
from selenium.common.exceptions import WebDriverException
from selenium.webdriver.chrome.options import Options

SELECTORS = [
    "html", "body", "main.site", "header.hero", "h1.glitch", ".ticker",
    ".ticker-track", ".ticker-text", "nav.links", "nav.links a",
    "article.panel.readable", ".ascii-frame", "pre.ascii", ".imgbox",
    "#ghostvideo", "#bgvideo", "#avstage", "#crt", "#scanlines", "#cmd",
    "canvas#matrix", "footer.site-foot",
]

# Only these can cause a visible reflow; a pure colour change is not a shift.
GEOMETRY_PROPS = [
    "position", "display", "width", "height", "maxWidth", "minHeight",
    "marginTop", "marginBottom", "paddingTop", "paddingBottom", "paddingLeft",
    "paddingRight", "borderTopWidth", "borderBottomWidth", "borderLeftWidth",
    "borderRightWidth", "boxSizing", "fontSize", "lineHeight", "flexDirection",
    "alignItems", "gap", "overflowX", "transform", "zIndex", "aspectRatio",
    "flexWrap", "textAlign", "insetBlockStart", "insetInlineStart",
]

PROBE = """
const sels = %s;
const out = {};
for (const sel of sels) {
  const el = document.querySelector(sel);
  if (!el) { out[sel] = null; continue; }
  const cs = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  const style = {};
  for (const p of %s) style[p] = cs.getPropertyValue(p);
  out[sel] = {rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)], style};
}
return out;
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:8788")
    ap.add_argument("--path", default="/")
    ap.add_argument("--window", default="1440,900")
    ap.add_argument("--json", default="")
    args = ap.parse_args()

    o = Options()
    o.add_argument("--headless=new")
    o.add_argument("--window-size=" + args.window)
    o.add_argument("--no-sandbox")
    o.add_argument("--disable-gpu")
    o.add_argument("--hide-scrollbars")

    d = webdriver.Chrome(options=o)
    js = PROBE % (json.dumps(SELECTORS), json.dumps(GEOMETRY_PROPS))
    try:
        # State 1: block the async swap so we see the blocking sheet alone.
        d.execute_cdp_cmd(
            "Page.addScriptToEvaluateOnNewDocument",
            {
                "source": """
                Object.defineProperty(window, '__htpNoAsync', {value: true});
                document.addEventListener('DOMContentLoaded', () => {
                  document.querySelectorAll('link[data-async-css]')
                    .forEach(l => l.remove());
                });
                """
            },
        )
        d.get(args.base.rstrip("/") + args.path)
        import time

        time.sleep(3)
        critical_only = d.execute_script(js)
    except WebDriverException as e:
        print(f"cdp/state-1 failed: {str(e)[:150]}")
        critical_only = {}
    finally:
        d.quit()

    # State 2: a normal load, everything applied.
    d2 = webdriver.Chrome(options=o)
    try:
        d2.get(args.base.rstrip("/") + args.path)
        import time

        time.sleep(6)
        full = d2.execute_script(js)
    finally:
        d2.quit()

    print(f"\n{'=' * 78}\n  CRITICAL CSS AUDIT  {args.path}\n{'=' * 78}")
    print("  'first' = render-blocking sheet only; 'final' = all async CSS applied\n")

    gaps = []
    for sel in SELECTORS:
        a, b = critical_only.get(sel), full.get(sel)
        if not a or not b:
            print(f"    [miss] {sel}")
            continue
        ra, rb = a["rect"], b["rect"]
        rect_moved = ra != rb
        diffs = [
            f"{p}: {a['style'][p] or '(unset)'} -> {b['style'][p] or '(unset)'}"
            for p in GEOMETRY_PROPS
            if a["style"].get(p) != b["style"].get(p)
        ]
        if not rect_moved and not diffs:
            print(f"    [ok  ] {sel:26} {ra}")
            continue
        gaps.append({"selector": sel, "first": ra, "final": rb, "diffs": diffs})
        mark = "SHIFT" if rect_moved else "styl"
        print(f"    [{mark}] {sel:26} {ra} -> {rb}")
        for dsc in diffs:
            print(f"             {dsc}")

    print(f"\n  {len(gaps)} selector(s) differ between first paint and final.")
    if args.json:
        with open(args.json, "w") as fh:
            json.dump({"criticalOnly": critical_only, "full": full, "gaps": gaps}, fh, indent=2)
        print(f"  JSON -> {args.json}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
