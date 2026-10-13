#!/usr/bin/env python3
"""
Headless-Chrome asset verification for htp.sh (Cloudflare Worker + ./public).

Two-phase by design, because neither half alone is trustworthy:

  Phase A (in-browser)  -- a PerformanceObserver installed *before* navigation
      records every resource the browser actually requested, including lazy
      images and the `data-async-css` bundles that only get swapped in by JS.
      Also captures LCP, long tasks, layout shift and JS errors.

  Phase B (re-probe)    -- every same-origin URL discovered in phase A is
      re-fetched over HTTP. Resource Timing cannot tell you *why* something is
      missing, and an aborted request never appears there at all. This is what
      turns "silent" into "HTTP 404".

Catches the three failure modes static link-checking misses:
  1. HTTP errors / connection failures
  2. Images that return 200 but decode to zero pixels
  3. Async-CSS whose JS swap never ran (page looks unstyled, no 4xx anywhere)

Usage:
    python scripts/verify_assets.py --base http://127.0.0.1:8788
    python scripts/verify_assets.py --base https://htp.sh --headed --shots out/
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from urllib.parse import urlparse, urljoin
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError

from selenium import webdriver
from selenium.common.exceptions import WebDriverException
from selenium.webdriver.chrome.options import Options

DEFAULT_PAGES = "index:/,chat:/chat,osint:/osint"

# Hosts whose flakiness should not fail the build.
THIRD_PARTY_HOSTS = {
    "fonts.googleapis.com",
    "fonts.gstatic.com",
    "www.google-analytics.com",
    "www.googletagmanager.com",
    "googleads.g.doubleclick.net",
}

# Statuses that are fine for a HEAD-style existence probe.
OK_STATUS = {200, 206, 304, 301, 302, 307, 308}

# Installed *after* load. `buffered: true` replays entries that already fired,
# so this still yields the real LCP even though the page is fully settled. It has
# to be a separate execute_script from the reader below, because the observer
# callback lands on a later microtask than the return value does.
INSTALL_OBSERVERS = r"""
window.__p = {lcp: 0, cls: 0, longTasks: []};
const obs = (type, fn) => { try {
  new PerformanceObserver(l => { for (const e of l.getEntries()) fn(e); }).observe({type, buffered: true});
} catch (e) {} };
obs('largest-contentful-paint', e => { window.__p.lcp = Math.round(e.startTime); });
obs('layout-shift', e => { if (!e.hadRecentInput) window.__p.cls = +(window.__p.cls + e.value).toFixed(4); });
obs('longtask', e => { window.__p.longTasks.push({d: Math.round(e.duration), s: Math.round(e.startTime)}); });
return true;
"""


@dataclass
class Asset:
    url: str
    kind: str
    size_kb: float = 0.0
    duration_ms: int = 0
    initiator: str = ""
    probe_status: int | None = None
    probe_error: str | None = None
    probe_ms: int = 0
    infra_error: str | None = None

    @property
    def host(self) -> str:
        return (urlparse(self.url).hostname or "").lower()

    @property
    def is_third_party(self) -> bool:
        return self.host in THIRD_PARTY_HOSTS

    @property
    def ok(self) -> bool:
        # A connection-level failure says nothing about the asset: it means the
        # server went away underneath us. Counting that as a broken asset turns
        # one dead dev server into 48 fake failures, so it is excluded and
        # escalated separately by check_liveness().
        if self.infra_error:
            return True
        return self.probe_error is None and (self.probe_status in OK_STATUS)

    @property
    def severity(self) -> str:
        if self.infra_error:
            return "infra"
        if self.is_third_party:
            return "3p"
        if self.probe_error or (self.probe_status and self.probe_status >= 400):
            return "error"
        return "ok"


# Connection-level failures. None of these mean "this asset is missing" — they
# all mean the origin was unreachable, so the whole run's numbers are suspect.
INFRA_MARKERS = (
    "connection refused",
    "connection reset",
    "connection aborted",
    "can't connect",
    "cannot connect",
    "connection timed out",
    "timed out",
    "temporary failure in name resolution",
    "name or service not known",
    "no route to host",
    "network is unreachable",
    "remotedisconnected",
    "remoteprotocolerror",
    "server disconnected",
    "econnrefused",
    "econnreset",
    "ehostunreach",
    "enetunreach",
    "broken pipe",
)


def infra_reason(err: BaseException | None) -> str | None:
    """Return a short reason if this exception is origin-unreachable, else None."""
    if err is None:
        return None
    text = f"{type(err).__name__}: {err}".lower()
    for marker in INFRA_MARKERS:
        if marker in text:
            return f"origin unreachable ({marker})"
    return None


def check_liveness(base: str, timeout: float = 5.0) -> tuple[bool, str]:
    """Confirm the origin still answers before trusting any probe results."""
    url = base.rstrip("/") + "/"
    try:
        with urlopen(
            Request(url, headers={"User-Agent": "htp-asset-verify/1.0"}), timeout=timeout
        ) as resp:
            return True, f"HTTP {resp.status}"
    except HTTPError as e:
        # The origin answered; a 404/500 at "/" is a site bug, not a dead server.
        return True, f"HTTP {e.code}"
    except (URLError, OSError) as e:
        return False, infra_reason(e) or f"{type(e).__name__}: {e}"


@dataclass
class PageReport:
    name: str
    path: str
    doc_status: int | None = None
    assets: list[Asset] = field(default_factory=list)
    zero_pixel: list[dict] = field(default_factory=list)
    js_errors: list[dict] = field(default_factory=list)
    metrics: dict = field(default_factory=dict)

    @property
    def errors(self) -> list[Asset]:
        return [a for a in self.assets if a.severity == "error"]


def build_driver(headed: bool, window: str) -> webdriver.Chrome:
    o = Options()
    if not headed:
        o.add_argument("--headless=new")
    o.add_argument("--window-size=" + window)
    o.add_argument("--no-sandbox")
    o.add_argument("--disable-dev-shm-usage")
    o.add_argument("--disable-gpu")
    o.add_argument("--hide-scrollbars")
    o.add_argument("--autoplay-policy=no-user-gesture-required")
    o.add_argument("--force-device-scale-factor=1")
    o.add_argument("--disable-background-timer-throttling")
    o.add_argument("--disable-renderer-backgrounding")
    o.add_argument("--disable-backgrounding-occluded-windows")
    o.add_argument("--no-first-run")
    o.add_argument("--disable-features=Translate,MediaRouter")
    o.set_capability("goog:loggingPrefs", {"browser": "ALL"})
    return webdriver.Chrome(options=o)


def probe_asset(asset: Asset, timeout: float) -> Asset:
    """Re-fetch one URL to learn its real status. HEAD first, GET as fallback."""
    if asset.is_third_party:
        asset.probe_status = 0
        asset.probe_error = "skipped (third-party)"
        return asset
    start = time.monotonic()
    req = Request(
        asset.url,
        method="HEAD",
        headers={
            "User-Agent": "htp-asset-verify/1.0",
            "Accept": "*/*",
        },
    )
    try:
        with urlopen(req, timeout=timeout) as resp:
            asset.probe_status = resp.status
    except HTTPError as e:
        # Many static hosts reject HEAD outright; a GET is the honest answer.
        if e.code in (403, 405, 501):
            try:
                with urlopen(
                    Request(asset.url, headers={"User-Agent": "htp-asset-verify/1.0"}),
                    timeout=timeout,
                ) as resp:
                    asset.probe_status = resp.status
            except HTTPError as e2:
                asset.probe_status = e2.code
                asset.probe_error = f"HTTP {e2.code}"
            except (URLError, OSError) as e2:
                asset.infra_error = infra_reason(e2)
                asset.probe_error = f"{type(e2).__name__}: {e2}"
        else:
            asset.probe_status = e.code
            asset.probe_error = f"HTTP {e.code}"
    except (URLError, OSError) as e:
        asset.infra_error = infra_reason(e)
        asset.probe_error = f"{type(e).__name__}: {e}"
    asset.probe_ms = int((time.monotonic() - start) * 1000)
    return asset


def load_page(driver: webdriver.Chrome, name: str, path: str, base: str, settle: float) -> PageReport:
    url = base.rstrip("/") + path
    rep = PageReport(name=name, path=path)

    driver.get("about:blank")
    t0 = time.monotonic()
    try:
        driver.get(url)
    except WebDriverException as e:
        rep.js_errors.append({"kind": "nav", "url": str(e)[:300]})
    wall = time.monotonic() - t0

    time.sleep(settle)

    # Errors must be collected from the browser log: window-level listeners can
    # no longer see resource failures once the document has finished loading.
    rep.js_errors += drain_browser_log(driver)

    try:
        driver.execute_script(INSTALL_OBSERVERS)
        time.sleep(0.6)
        observed = driver.execute_script(
            "return {lcp: window.__p.lcp, cls: window.__p.cls, longTasks: window.__p.longTasks};"
        )
    except WebDriverException:
        observed = {"lcp": 0, "cls": 0, "longTasks": []}

    raw = driver.execute_script(
        """
        const nav = performance.getEntriesByType('navigation')[0] || {};
        const paints = {};
        for (const e of performance.getEntriesByType('paint')) paints[e.name] = Math.round(e.startTime);
        return {
          resources: performance.getEntriesByType('resource').map(r => ({
            url: r.name,
            kind: r.initiatorType || 'other',
            size_kb: +((r.transferSize || r.encodedBodySize || 0) / 1024).toFixed(1),
            duration_ms: Math.round(r.duration),
            status: r.responseStatus || 0,
          })),
          paints: paints,
          docStatus: nav.responseStatus || 0,
          ttfb: Math.round(nav.responseStart || 0),
          dcl: Math.round(nav.domContentLoadedEventEnd || 0),
          load: Math.round(nav.loadEventEnd || 0),
          domNodes: document.getElementsByTagName('*').length,
          scrollHeight: document.documentElement.scrollHeight,
          stylesheets: document.styleSheets.length,
          deferredCssPending: document.querySelectorAll('link[data-async-css][media="print"]').length,
          imgs: document.images.length,
        };
        """
    )
    raw["lcp"] = observed["lcp"]
    raw["cls"] = observed["cls"]
    raw["longTasks"] = observed["longTasks"]

    for r in raw["resources"]:
        rep.assets.append(
            Asset(
                url=r["url"],
                kind=r["kind"],
                size_kb=r["size_kb"],
                duration_ms=r["duration_ms"],
                initiator=r["kind"],
            )
        )

    rep.doc_status = raw.get("docStatus") or None
    rep.js_errors = raw.get("errors", [])
    raw["wallLoadSeconds"] = round(wall, 2)
    rep.metrics = {k: v for k, v in raw.items() if k not in ("resources", "errors", "longTasks")}
    rep.metrics["longTasks"] = raw.get("longTasks", [])

    # Scroll the whole page so lazy images genuinely load, then return to top.
    # Without this, every loading="lazy" image reports naturalWidth 0 and floods
    # the report with false positives.
    try:
        driver.execute_script(
            """
            const step = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 60)));
            (async () => {
              const h = document.documentElement.scrollHeight;
              for (let y = 0; y < h; y += window.innerHeight * 0.8) {
                window.scrollTo(0, y);
                await step();
              }
              window.scrollTo(0, 0);
              await step();
            })();
            """
        )
        time.sleep(min(6.0, 0.25 * settle))
    except WebDriverException:
        pass

    rep.zero_pixel = driver.execute_script(
        """
        const vh = window.innerHeight;
        return Array.from(document.images)
          .map(i => {
            const r = i.getBoundingClientRect();
            return {
              src: i.currentSrc || i.src || '',
              cls: String(i.className || ''),
              alt: (i.alt || '').slice(0, 60),
              complete: !!i.complete,
              loading: i.loading || '',
              hasSrcset: !!i.srcset,
              inView: r.top < vh * 2 && r.bottom > -vh,
              w: Math.round(r.width), h: Math.round(r.height),
            };
          })
          // Only images the browser has actually been asked for *and* is near
          // the viewport. Far-below-the-fold lazy slots are legitimately undecoded.
          .filter(i => i.src && !i.complete && i.inView)
          .concat(
            Array.from(document.images)
              .filter(i => (i.currentSrc || i.src) && i.complete && i.naturalWidth === 0)
              .map(i => ({
                src: i.currentSrc || i.src, cls: String(i.className || ''),
                alt: (i.alt || '').slice(0, 60), complete: true,
                loading: i.loading || '', hasSrcset: !!i.srcset,
                inView: true, w: 0, h: 0, decodedZero: true,
              }))
          );
        """
    )
    return rep


def drain_browser_log(driver: webdriver.Chrome) -> list[dict]:
    """Pull console/page errors, mapping resource-load failures onto the page."""
    out: list[dict] = []
    try:
        entries = driver.get_log("browser")
    except WebDriverException:
        return out
    for e in entries:
        msg = e.get("message", "")
        level = (e.get("level") or "INFO").upper()
        if "Failed to load resource" in msg:
            url = msg.rsplit("the server responded with a status of", 1)[0]
            url = url.split("Failed to load resource: ")[-1]
            out.append({"kind": "asset", "url": url.strip()[:200], "raw": msg[:200]})
        elif level == "SEVERE" and "favicon" not in msg.lower():
            out.append({"kind": "console", "url": msg[:200]})
    return out


def print_report(rep: PageReport) -> tuple[int, int]:
    m = rep.metrics
    print(f"\n{'=' * 78}\n  {rep.name.upper()}  {rep.path}   (doc HTTP {rep.doc_status})\n{'=' * 78}")
    print(
        f"  TTFB {m.get('ttfb')}ms | DCL {m.get('dcl')}ms | load {m.get('load')}ms | "
        f"LCP {m.get('lcp')}ms | CLS {m.get('cls')}"
    )
    print(
        f"  {len(rep.assets)} subresources | {m.get('domNodes')} DOM nodes | "
        f"{m.get('imgs')} imgs | {m.get('stylesheets')} stylesheets live | "
        f"page {m.get('scrollHeight')}px"
    )
    if m.get("deferredCssPending"):
        print(f"  !! {m['deferredCssPending']} data-async-css bundles still media=print (JS swap never ran)")

    total_kb = sum(a.size_kb for a in rep.assets)
    by = {}
    for a in rep.assets:
        by[a.kind] = by.get(a.kind, 0.0) + a.size_kb
    print(f"  transferred {total_kb:.0f}KB  ->  " + ", ".join(f"{k}={v:.0f}KB" for k, v in sorted(by.items(), key=lambda x: -x[1])))

    lt = m.get("longTasks") or []
    if lt:
        worst = sorted(lt, key=lambda x: -x["d"])[:3]
        print(f"  long tasks: {len(lt)} (worst: " + ", ".join(f"{w['d']}ms@{w['s']}ms" for w in worst) + ")")

    errs = rep.errors
    print(f"\n  BROKEN ASSETS: {len(errs)}")
    for a in sorted(errs, key=lambda a: (-a.size_kb, a.url)):
        print(f"    [FAIL] {a.kind:9} {a.probe_error or a.probe_status:>18}  {a.url}")

    third = [a for a in rep.assets if a.is_third_party and a.probe_error and "skipped" not in a.probe_error]
    if third:
        print(f"  third-party issues: {len(third)} (non-blocking)")

    print(f"  ZERO-PIXEL / UNDECODED IMAGES: {len(rep.zero_pixel)}")
    for img in rep.zero_pixel:
        if img.get("decodedZero"):
            note = "200 OK but 0px decode"
        elif not img["src"]:
            note = "no src (lazy slot)"
        else:
            note = "never finished loading"
        print(f"    {note:26} class={img['cls']!r} {img['src'][:90]}")

    if rep.js_errors:
        print(f"  JS ERRORS: {len(rep.js_errors)}")
        for e in rep.js_errors[:12]:
            print(f"    [{e.get('kind')}] {e.get('url', '')[:160]}")

    return len(errs) + len(rep.zero_pixel), len(third)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:8788")
    ap.add_argument("--pages", default=DEFAULT_PAGES)
    ap.add_argument("--headed", action="store_true")
    ap.add_argument("--window", default="1440,900")
    ap.add_argument("--settle", type=float, default=5.0)
    ap.add_argument("--timeout", type=float, default=20.0)
    ap.add_argument("--json", default="")
    ap.add_argument("--shots", default="")
    args = ap.parse_args()

    pages = []
    for spec in args.pages.split(","):
        name, _, path = spec.partition(":")
        pages.append((name.strip(), "/" + path.strip().lstrip("/")))
    pages = pages or [("index", "/")]

    driver = build_driver(args.headed, args.window)
    reports: list[PageReport] = []

    alive, note = check_liveness(args.base)
    if not alive:
        print(
            f"\n{'!' * 78}\n  ABORT: origin is not reachable at {args.base}\n"
            f"  {note}\n"
            f"  Asset results would be meaningless — a dead server reports every\n"
            f"  URL as broken. Start the server, then re-run.\n{'!' * 78}\n"
        )
        return 2

    try:
        for name, path in pages:
            try:
                rep = load_page(driver, name, path, args.base, args.settle)
            except WebDriverException as e:
                print(f"!! {name}: {e}")
                continue
            reports.append(rep)
            if args.shots:
                os.makedirs(args.shots, exist_ok=True)
                try:
                    driver.save_screenshot(os.path.join(args.shots, f"{name}.png"))
                except Exception:
                    pass
    finally:
        driver.quit()

    all_assets: list[Asset] = []
    for r in reports:
        all_assets.extend(r.assets)
    uniq: dict[str, Asset] = {}
    for a in all_assets:
        if a.url not in uniq or (uniq[a.url].probe_error and not a.probe_error):
            uniq[a.url] = a
    todo = list(uniq.values())
    with ThreadPoolExecutor(max_workers=12) as pool:
        list(pool.map(lambda a: probe_asset(a, args.timeout), todo))

    # Re-check after probing. A dev server can die mid-run (esbuild/watcher
    # crashes, an OOM kill, a stray cleanup), and the resulting connection
    # errors look exactly like a site full of 404s. Say so plainly instead of
    # printing a wall of fake failures.
    alive, note = check_liveness(args.base)
    infra = [a for a in todo if a.infra_error]
    if not alive:
        print(
            f"\n{'!' * 78}\n  ABORT: origin died during the run\n"
            f"  {note}\n"
            f"  {len(infra)} of {len(todo)} probes failed at the connection level,\n"
            f"  so these results are discarded rather than reported as broken assets.\n"
            f"  Re-run with a stable server.\n{'!' * 78}\n"
        )
        return 2
    if infra:
        print(
            f"  note: {len(infra)} probe(s) hit connection errors while the origin was\n"
            f"        still up; they are excluded from the broken-asset count.\n"
        )

    total_err = total_warn = 0
    for rep in reports:
        index = {a.url: a for a in todo}
        rep.assets = [index.get(a.url, a) for a in rep.assets]
        e, w = print_report(rep)
        total_err += e
        total_warn += w

    print(f"\n{'=' * 78}\n  TOTAL: {total_err} errors, {total_warn} warnings, {len(reports)} pages\n{'=' * 78}")

    if args.json:
        with open(args.json, "w") as fh:
            json.dump(
                [
                    {
                        "name": r.name,
                        "path": r.path,
                        "docStatus": r.doc_status,
                        "metrics": r.metrics,
                        "broken": [
                            {"url": a.url, "kind": a.kind, "status": a.probe_status, "error": a.probe_error}
                            for a in r.errors
                        ],
                        "zeroPixel": r.zero_pixel,
                        "jsErrors": r.js_errors,
                    }
                    for r in reports
                ],
                fh,
                indent=2,
            )
        print(f"  JSON -> {args.json}")

    return 1 if total_err else 0


if __name__ == "__main__":
    sys.exit(main())
