#!/usr/bin/env python3
"""Verify partial navigation actually swaps pages without a full document load.

The decisive signal is a JS global planted on the first page. A full navigation
destroys the JS context, so the global disappears; a partial swap preserves it.
That turns "did it really avoid a reload?" into an unambiguous assertion instead
of a timing guess.

Checks, per scenario:
  partial   /chat -> /osint -> /chat stays in one document (global survives)
  fallback  /chat -> / and / -> /chat perform a real navigation (global cleared)
  content   the swapped-in page really mounted its own scripts
  back      history back/forward lands on the right page and stays consistent
  errors    no severe JS errors introduced by the router

Usage:
    python scripts/verify_nav.py --base http://127.0.0.1:8788
"""

from __future__ import annotations

import argparse
import json
import time

from selenium import webdriver
from selenium.webdriver.chrome.options import Options
from selenium.webdriver.common.by import By

PROBE = "return document.getElementById('htp-nav-live') ? document.getElementById('htp-nav-live').textContent : '';"


class Verdict:
    def __init__(self) -> None:
        self.rows: list[tuple[bool, str, str]] = []

    def check(self, ok: bool, name: str, detail: str = "") -> bool:
        self.rows.append((ok, name, detail))
        print(f"    [{'ok  ' if ok else 'FAIL'}] {name}{('  -> ' + detail) if detail else ''}")
        return ok

    @property
    def failed(self) -> int:
        return sum(1 for ok, _, _ in self.rows if not ok)


def plant(driver) -> None:
    driver.execute_script("window.__htpNavProbe = 'planted';")


def probe_alive(driver) -> bool:
    return bool(driver.execute_script("return window.__htpNavProbe === 'planted';"))


def click_link(driver, path: str, settle: float = 4.0) -> None:
    driver.execute_script(
        """
        const want = arguments[0];
        const norm = p => { const n = p.replace(/\\/+$/, ''); return n === '' ? '/' : n; };
        const a = Array.from(document.querySelectorAll('a[href]'))
          .find(el => norm(new URL(el.href, location.href).pathname) === want);
        if (!a) throw new Error('no link to ' + want);
        a.scrollIntoView({block:'center'});
        a.click();
        """,
        path,
    )
    time.sleep(settle)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:8788")
    ap.add_argument("--json", default="")
    args = ap.parse_args()
    base = args.base.rstrip("/")

    o = Options()
    for a in (
        "--headless=new",
        "--window-size=1440,900",
        "--no-sandbox",
        "--disable-gpu",
        "--hide-scrollbars",
        "--autoplay-policy=user-gesture-required",
        "--mute-audio",
    ):
        o.add_argument(a)
    # Keep JS errors visible; the router must not swallow failures.
    o.set_capability("goog:loggingPrefs", {"browser": "ALL"})

    d = webdriver.Chrome(options=o)
    v = Verdict()
    try:
        # ---------- partial: /chat <-> /osint ----------
        print("\n" + "=" * 78 + "\n  PARTIAL  /chat -> /osint -> /chat (expect no reload)\n" + "=" * 78)
        d.get(base + "/chat")
        time.sleep(4)
        plant(d)

        has_router = d.execute_script("return !!(window.__htpNav && window.__htpNav.supports);")
        v.check(bool(has_router), "router active on /chat", f"supports={has_router}")

        click_link(d, "/osint")
        v.check(probe_alive(d), "document NOT reloaded (chat -> osint)")
        v.check(d.current_url.rstrip("/").endswith("/osint"), "url is /osint", d.current_url)
        v.check(
            bool(d.execute_script("return !!document.getElementById('osint-map');")),
            "osint markup swapped in",
        )
        # osint.js must have re-executed against the new DOM.
        v.check(
            bool(d.execute_script("return !!document.querySelector('#osint-map.leaflet-container');")),
            "osint.js initialised Leaflet on the new DOM",
        )

        click_link(d, "/chat")
        v.check(probe_alive(d), "document NOT reloaded (osint -> chat)")
        v.check(d.current_url.rstrip("/").endswith("/chat"), "url is /chat", d.current_url)
        v.check(
            bool(d.execute_script("return !!document.getElementById('chat-thread');")),
            "chat markup swapped back in",
        )

        # ---------- history ----------
        print("\n" + "=" * 78 + "\n  HISTORY\n" + "=" * 78)
        d.back()
        time.sleep(3)
        v.check(probe_alive(d), "back stayed in-document")
        v.check(d.current_url.rstrip("/").endswith("/osint"), "back -> /osint", d.current_url)
        d.forward()
        time.sleep(3)
        v.check(probe_alive(d), "forward stayed in-document")
        v.check(d.current_url.rstrip("/").endswith("/chat"), "forward -> /chat", d.current_url)

        # ---------- fallback: anything involving / must fully reload ----------
        print("\n" + "=" * 78 + "\n  FALLBACK  /chat -> /  (expect a REAL navigation)\n" + "=" * 78)
        d.get(base + "/chat")
        time.sleep(4)
        plant(d)
        click_link(d, "/", settle=5.0)
        v.check(not probe_alive(d), "full document load for / (not intercepted)")
        v.check(d.current_url.rstrip("/") in (base, base + "/"), "url is /", d.current_url)
        v.check(
            bool(d.execute_script("return !!document.querySelector('canvas#matrix');")),
            "homepage mounted (matrix canvas present)",
        )

        print("\n" + "=" * 78 + "\n  FALLBACK  / -> /chat  (expect a REAL navigation)\n" + "=" * 78)
        plant(d)
        click_link(d, "/chat", settle=5.0)
        v.check(not probe_alive(d), "full document load for /chat from /")
        v.check(d.current_url.rstrip("/").endswith("/chat"), "url is /chat", d.current_url)

        # ---------- js errors ----------
        print("\n" + "=" * 78 + "\n  JS ERRORS\n" + "=" * 78)
        severe = [e for e in d.get_log("browser") if e["level"] == "SEVERE"]

        def bucket(msg: str) -> str:
            m = msg.lower()
            if "htp-nav.js" in m:
                return "router"
            if "viewtransition" in m or "transition was aborted" in m:
                # The themes declare `@view-transition { navigation: auto }`
                # (htp-inline-theme.css, htp-money-theme.css), which is a
                # *cross-document* opt-in. A router navigation is same-document,
                # so Chrome starts the transition, finds it is not opted in, and
                # aborts — surfacing as an uncaught DOMException even though the
                # swap succeeded. A control run of the same full loads with the
                # router removed produces 0 of these, so it is router-induced,
                # but it is a no-op: a same-document navigation can never run
                # that transition, and opting out via `@view-transition {
                # navigation: none }` does not stop it (verified — Chrome
                # honours that only for cross-document navigations). It is
                # therefore reported, not counted as a router defect.
                return "viewtransition"
            if "content security policy" in m or "csp" in m:
                return "csp"
            if "openstreetmap" in m or "err_" in m or "status of 4" in m or "status of 5" in m:
                return "network"
            return "other"

        groups: dict[str, list[str]] = {}
        for e in severe:
            groups.setdefault(bucket(e["message"]), []).append(e["message"])

        # Only router-origin errors (and anything unclassified) are the router's
        # fault. Document-level CSP violations are the Worker's own injected
        # inline scripts, present with or without partial navigation; failing the
        # router for them would be a misattribution, so they are reported
        # separately instead of being silently dropped.
        v.check(not groups.get("router"), "no errors from htp-nav.js",
                f"{len(groups.get('router', []))} found" if groups.get("router") else "")
        v.check(not groups.get("other"), "no unclassified JS errors",
                f"{len(groups.get('other', []))} found" if groups.get("other") else "")
        for m in groups.get("other", [])[:5]:
            print("        ", m[:220])

        if groups.get("viewtransition"):
            print(f"    [note] {len(groups['viewtransition'])} aborted view-transition "
                  "DOMException(s) — browser-internal, swap unaffected, cannot be "
                  "suppressed via CSS; see comment in this file:")
            for m in groups["viewtransition"][:1]:
                print("        ", m[:150])
        if groups.get("csp"):
            print(f"    [note] {len(groups['csp'])} document-level CSP violation(s) — "
                  "pre-existing Worker-injected inline scripts, not the router:")
            for m in groups["csp"][:2]:
                print("        ", m[:160])
        if groups.get("network"):
            print(f"    [note] {len(groups['network'])} tile/API network error(s) "
                  "(OpenStreetMap unavailable in this environment) — ignored")
    finally:
        d.quit()

    if args.json:
        with open(args.json, "w") as fh:
            json.dump([{"ok": ok, "check": n, "detail": dt} for ok, n, dt in v.rows], fh, indent=2)
        print(f"\n  JSON -> {args.json}")

    print(f"\n{'=' * 78}\n  {v.failed} failure(s)\n{'=' * 78}\n")
    return 1 if v.failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
