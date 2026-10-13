#!/usr/bin/env python3
"""Attribute layout shifts to specific elements, so layout fixes are targeted.

CLS as a single number tells you the page is bad; it does not tell you which box
moved. This records every shift entry with its node, the previous and current
rect, and the distance travelled, then ranks the worst offenders.

Requires the PerformanceObserver to exist before first paint, so the script is
injected via CDP Page.addScriptToEvaluateOnNewDocument.

Usage:
    python scripts/diagnose_cls.py --base http://127.0.0.1:8788 --path /
"""

from __future__ import annotations

import argparse
import json
import time

from selenium import webdriver
from selenium.common.exceptions import WebDriverException
from selenium.webdriver.chrome.options import Options

INIT = r"""
window.__cls = [];
const desc = n => {
  if (!n || n.nodeType !== 1) return String(n && n.nodeName || '?');
  let s = n.tagName.toLowerCase();
  if (n.id) s += '#' + n.id;
  if (n.className && typeof n.className === 'string')
    s += '.' + n.className.trim().split(/\s+/).slice(0, 3).join('.');
  return s;
};
try {
  new PerformanceObserver(list => {
    for (const e of list.getEntries()) {
      if (e.hadRecentInput) continue;
      for (const src of e.sources || []) {
        const n = src.node;
        window.__cls.push({
          value: +e.value.toFixed(5),
          time: Math.round(e.startTime),
          node: desc(n),
          id: n && n.id || '',
          cls: n && typeof n.className === 'string' ? n.className : '',
          tag: n && n.tagName ? n.tagName.toLowerCase() : '',
          from: src.previousRect ? [Math.round(src.previousRect.x), Math.round(src.previousRect.y),
                                     Math.round(src.previousRect.width), Math.round(src.previousRect.height)] : null,
          to: src.currentRect ? [Math.round(src.currentRect.x), Math.round(src.currentRect.y),
                                 Math.round(src.currentRect.width), Math.round(src.currentRect.height)] : null,
        });
      }
    }
  }).observe({type: 'layout-shift', buffered: true});
} catch (e) {}
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:8788")
    ap.add_argument("--path", default="/")
    ap.add_argument("--settle", type=float, default=7.0)
    ap.add_argument("--headed", action="store_true")
    ap.add_argument("--window", default="1440,900")
    ap.add_argument("--json", default="")
    args = ap.parse_args()

    o = Options()
    if not args.headed:
        o.add_argument("--headless=new")
    o.add_argument("--window-size=" + args.window)
    o.add_argument("--no-sandbox")
    o.add_argument("--disable-gpu")
    o.add_argument("--hide-scrollbars")
    o.add_argument("--disable-dev-shm-usage")
    o.set_capability("goog:loggingPrefs", {"browser": "ALL"})

    d = webdriver.Chrome(options=o)
    try:
        d.get("about:blank")
        # Retry: the first CDP call on a cold session can deadlock in chromedriver.
        for attempt in range(3):
            try:
                d.execute_cdp_cmd("Page.addScriptToEvaluateOnNewDocument", {"source": INIT})
                break
            except WebDriverException as e:
                print(f"  cdp inject attempt {attempt + 1} failed: {str(e)[:120]}")
                time.sleep(2)
        else:
            print("FATAL: could not install the layout-shift observer")
            return 2

        d.get(args.base.rstrip("/") + args.path)
        time.sleep(args.settle)
        # Force lazy content in so its arrival also gets attributed.
        d.execute_script(
            "const s=()=>new Promise(r=>setTimeout(r,60));"
            "(async()=>{const h=document.documentElement.scrollHeight;"
            "for(let y=0;y<h;y+=innerHeight*0.8){scrollTo(0,y);await s();}scrollTo(0,0);})();"
        )
        time.sleep(2.5)

        entries = d.execute_script("return window.__cls || [];")
        total = d.execute_script(
            "return +new Promise(r=>{let v=0;new PerformanceObserver(l=>{"
            "for(const e of l.getEntries())if(!e.hadRecentInput)v+=e.value;}).observe("
            "{type:'layout-shift',buffered:true});r(0)});"
        )
        styles = d.execute_script(
            """
            return {
              sheets: document.styleSheets.length,
              fonts: Array.from(document.fonts || []).map(f => f.family + ' ' + f.weight + ' ' + f.status).slice(0, 20),
              pendingAsync: document.querySelectorAll('link[data-async-css][media="print"]').length,
              fontsReady: document.fonts ? document.fonts.status : 'n/a',
            };
            """
        )
    finally:
        d.quit()

    total_v = round(sum(e["value"] for e in entries), 4)
    print(f"\n{'=' * 78}\n  CLS SOURCES  {args.path}   (total {total_v})\n{'=' * 78}")
    if not entries:
        print("  no shift entries recorded")
        return 0

    by_node: dict[str, dict] = {}
    for e in entries:
        k = e["node"]
        acc = by_node.setdefault(k, {"node": k, "tag": e["tag"], "count": 0, "value": 0.0, "first": 1e9, "last": 0})
        acc["count"] += 1
        acc["value"] += e["value"]
        acc["first"] = min(acc["first"], e["time"])
        acc["last"] = max(acc["last"], e["time"])

    ranked = sorted(by_node.values(), key=lambda a: -a["value"])
    print(f"  {len(entries)} shift events across {len(ranked)} distinct elements\n")
    for a in ranked[:12]:
        print(
            f"    {a['value']:.4f}  {a['count']:>3}x  t={a['first']}-{a['last']}ms  "
            f"<{a['tag']}> {a['node'][:80]}"
        )
        worst = max((e for e in entries if e["node"] == a["node"]), key=lambda e: e["value"])
        if worst["from"] and worst["to"]:
            print(f"              from {worst['from']}  ->  to {worst['to']}")

    print(f"\n  stylesheets live: {styles['sheets']} | fonts: {styles['fontsReady']} | "
          f"async-css still pending: {styles['pendingAsync']}")
    if styles["fonts"]:
        print(f"  font faces: {', '.join(styles['fonts'][:8])}")

    if args.json:
        with open(args.json, "w") as fh:
            json.dump({"total": total_v, "styles": styles, "ranked": ranked, "entries": entries}, fh, indent=2)
        print(f"  JSON -> {args.json}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
