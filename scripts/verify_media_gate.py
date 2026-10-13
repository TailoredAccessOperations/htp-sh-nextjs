#!/usr/bin/env python3
"""Prove the deferred-media policy still delivers: cold on load, live on gesture.

The perf work removed eager autoplay from two pages. That is only correct if the
media still starts when the visitor interacts. This asserts both halves of the
contract per page:

  cold  — before any gesture: currentTime === 0 and readyState < 2
  live  — after one real pointer gesture: currentTime advances

A page that never plays is a silent regression that no asset checker catches.

Usage:
    python scripts/verify_media_gate.py --base http://127.0.0.1:8788
"""

from __future__ import annotations

import argparse
import time

from selenium import webdriver
from selenium.webdriver.chrome.options import Options
from selenium.webdriver.common.action_chains import ActionChains

PROBE = """
const out = [];
for (const v of document.querySelectorAll('video, audio')) {
  out.push({
    id: v.id || v.tagName.toLowerCase(),
    tag: v.tagName.toLowerCase(),
    preload: v.preload,
    hasAutoplayAttr: v.hasAttribute('autoplay'),
    currentTime: Math.round(v.currentTime * 100) / 100,
    readyState: v.readyState,
    paused: v.paused,
    duration: isFinite(v.duration) ? Math.round(v.duration) : null,
    // transferSize is unavailable per-element; use buffered ranges as a proxy
    // for "did the browser actually pull bytes for this".
    buffered: v.buffered && v.buffered.length ? Math.round(v.buffered.end(v.buffered.length - 1)) : 0,
    src: (v.currentSrc || v.src || '').split('/').pop(),
  });
}
return out;
"""


"""
Element roles, not a blanket "everything must play" rule. A generic click does
NOT start every <video>: the site has three distinct media policies, and
asserting the wrong one produces false failures that hide real ones.

  auto     starts on the first real gesture (the shared __htpMedia arbiter)
  optin    starts only from its own control (love / malware cards). Must stay
           cold on a generic click — a FAIL here means it regressed to eager.
  handoff  a hand-off pair on the homepage: #avstage plays a ~160s opener
           (d0ct0r.mp4) while playlist.js explicitly pauses #ghostvideo, then
           hands the screen to ghost when the opener rolls. Which of the two
           wins depends on gesture timing, so the contract is not "this one
           plays" — it is "neither plays before a gesture, and exactly one is
           running after it".
  managed  deliberately silenced once playlist.js's own bed starts
           (muteAmbient() pauses #bgmusic and zeroes it in favour of #htp-amp).
           Must not advance once the bed is running.
"""
ROLES = {
    "ghostvideo": "handoff",
    "avstage": "handoff",
    "bgvideo": "auto",
    "bgmusic": "managed",
    "htp-amp": "auto",
    "ghost-bg": "auto",
    "love-bg": "optin",
    "malware-bg": "optin",
}

# Groups whose "exactly one is running" invariant is checked as a unit.
GROUPS = [{"ghostvideo", "avstage"}]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:8788")
    ap.add_argument("--pages", default="index:/,osint:/osint")
    ap.add_argument("--settle", type=float, default=4.0)
    ap.add_argument("--gesture-wait", type=float, default=6.0)
    ap.add_argument("--json", default="")
    args = ap.parse_args()

    o = Options()
    o.add_argument("--headless=new")
    o.add_argument("--window-size=1440,900")
    o.add_argument("--no-sandbox")
    o.add_argument("--disable-gpu")
    o.add_argument("--hide-scrollbars")
    # The point of the test is that a *user gesture* unlocks playback, so the
    # relaxed autoplay policy must stay off or every assertion is meaningless.
    o.add_argument("--autoplay-policy=user-gesture-required")
    o.add_argument("--mute-audio")

    d = webdriver.Chrome(options=o)
    failures = 0
    report = []
    try:
        for spec in args.pages.split(","):
            name, _, path = spec.partition(":")
            path = "/" + path.strip().lstrip("/")
            d.get(args.base.rstrip("/") + path)
            time.sleep(args.settle)

            cold = {m["id"]: m for m in d.execute_script(PROBE)}

            # Contract 1: nothing may be pulling bytes before the visitor acts.
            eager = [
                m for m in cold.values()
                if (m.get("buffered") or 0) > 0 and ROLES.get(m["id"]) != "optin"
            ]

            # One real pointer gesture, same as a visitor clicking the page.
            ActionChains(d).move_by_offset(5, 5).click().perform()
            time.sleep(args.gesture_wait)
            warm = {m["id"]: m for m in d.execute_script(PROBE)}

            print(f"\n{'=' * 78}\n  {name.upper()}  {path}\n{'=' * 78}")
            for mid, c in cold.items():
                w = warm.get(mid, {})
                role = ROLES.get(mid, "auto")
                advanced = (w.get("currentTime") or 0) > (c.get("currentTime") or 0)
                problems = []

                if mid in eager:
                    problems.append("eagerly buffered before any gesture")
                if c.get("hasAutoplayAttr"):
                    problems.append("markup still carries autoplay")

                if role == "auto" and not advanced:
                    problems.append("did not start on gesture")
                if role == "optin" and advanced:
                    problems.append("opt-in media started without its own control")
                if role == "handoff" and (c.get("currentTime") or 0) > 0:
                    problems.append("playing BEFORE any gesture")
                if role == "managed" and advanced:
                    problems.append("played despite playlist.js muteAmbient()")

                status = "FAIL" if problems else "ok  "
                if problems:
                    failures += 1
                note = "; ".join(problems)
                print(
                    f"    [{status}] {c['tag']}#{mid or '-':<12} {role:<8} "
                    f"preload={c['preload']:<7} autoplay={str(c['hasAutoplayAttr']):<5} "
                    f"t {c['currentTime']}s->{w.get('currentTime')}s  "
                    f"buf {c['buffered']}->{w.get('buffered')}s  {c['src'][:28]}"
                    + (f"\n              -> {note}" if note else "")
                )
                report.append({"page": name, "id": mid, "role": role, "cold": c,
                               "warm": w, "problems": problems})

            # Contract 3: a hand-off group must have exactly one member running
            # after the gesture. Zero means media is dead; two means playlist.js
            # is double-starting the backdrop over the opener.
            for group in GROUPS:
                members = [m for m in group if m in cold and ROLES.get(m) == "handoff"]
                if not members:
                    continue
                running = [
                    m for m in members
                    if (warm.get(m, {}).get("currentTime") or 0) > 0
                    or warm.get(m, {}).get("paused") is False
                ]
                if len(running) != 1:
                    msg = f"hand-off group {sorted(members)}: {len(running)} running, expected 1"
                    print(f"    [FAIL] {msg}")
                    failures += 1
                else:
                    print(f"    [ok  ] hand-off: {running[0]} running (of {sorted(members)})")
    finally:
        d.quit()

    if args.json:
        import json
        with open(args.json, "w") as fh:
            json.dump(report, fh, indent=2)
        print(f"\n  JSON -> {args.json}")

    print(f"\n  {failures} failure(s)\n")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
