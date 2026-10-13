# ngx_waf Port → htp.sh WAF Module — Design

- **Date:** 2026-09-24
- **Status:** Design (pending user review)
- **Source tool:** [ADD-SP/ngx_waf](https://github.com/ADD-SP/ngx_waf) (BSD 3-Clause) — cloned for study at `/var/folders/nc/7tkqb1t13nz8z5mflvg04_wh0000gn/T/opencode/ngx_waf`
- **Target:** htp.sh Cloudflare Workers app — Cloudflare Worker backend (`src/`) + static bucket (`public/`), Vanilla JS frontend, CSP `connect-src 'self'`, zero API keys.

## 1. Goal

Compress `ngx_waf`'s protection model into a **data-driven Web Application Firewall module** that guards **every request** to the htp.sh worker (all 5 static pages + all API routes) at a single choke point. Rule sets are carried **verbatim from ngx_waf's `assets/rules/*`** so behavior matches the upstream tool; the C/ModSecurity machinery (VM, libinjection, captcha SDKs, crawler verification, under-attack challenge, LRU/mem-pool) is **excluded** — it has no Workers equivalent and would only add attack surface.

**Non-goals:** ModSecurity `SecRule` language/VM; hCaptcha/reCAPTCHA; Google/Bing/Baidu crawler verification; cookie-challenge "under attack" splash; persistent (Durable Object) state; external rule-feed services.

## 2. Feature catalog → port mapping

| ngx_waf feature (directive/mode) | Port | Notes |
|---|---|---|
| `waf` on/off | `SITE_WAF_ENABLED` var | default `1` |
| URL rules (`assets/rules/url`) | gate 2 | data file `url.json` |
| Query-arg rules (`assets/rules/args`) | gate 3 | `args.json`; SQLi/LFI/XSS patterns |
| POST/body rules (`assets/rules/post`) | gate 7 | `post.json` + SQLi/XSS pattern set |
| Cookie rules (`assets/rules/cookie`) | gate 4 | `cookie.json` |
| Referer rules (`assets/rules/referer`) | gate 5 | `referer.json` |
| User-agent rules (`assets/rules/user-agent`) | gate 6 | `user-agent.json` (sqlmap/nikto/zgrab/…) |
| IP black/white (`white-ipv4/6`, `black-ipv4/6`) | gate 1 | `ip-black.json`, `ip-white.json`; CIDR v4+v6. Upstream ships these lists **empty** (user-supplied) — we ship the same, engine wired |
| White URL / white referer exceptions | gates 2/5 pre-check | `white-url.json`, `white-referer.json` (also empty upstream) |
| CC deny (`waf_cc_deny rate=Nr/m duration=…`) | gate 8 | per-IP rate in req/minute → block for duration; port uses `CC_RATE`(r/m)/`CC_BLOCK_MS` |
| `waf_http_status` | `SITE_WAF_BLOCK_STATUS` (403) | strict block mirroring nginx |
| `waf_priority` | fixed gate order (above) | env-tunable later if needed |
| `waf_cache` LRU | excluded | worker isolates, ledger eviction covers CC |
| `waf_under_attack`, captcha, crawler verify | excluded | non-goals |
| Logging (`waf_log`, `waf_rule_details`) | `x-htp-waf` / `x-htp-waf-rule` headers + `SITE_WAF_MONITOR_ONLY` | monitor mode logs instead of blocking |

## 3. Rule data schema (`data/waf/*.json`)

Each class file is an array of objects; the `rule` regex text is **copied verbatim** from the corresponding `assets/rules/*` line, so porting is mechanical (converter script in P1 asserts line-count parity).

```json
[
  { "rule": "(?i)(?:zgrab)",                 "note": "user-agent#1", "level": "high" },
  { "rule": "(?i)(?:select.+(from|limit))", "note": "args#4",        "level": "high" }
]
```

Files: `url.json` (6), `args.json` (22), `post.json` (19), `cookie.json` (20), `referer.json` (6), `user-agent.json` (28) — rule counts match the upstream files exactly — plus `white-url.json`, `white-referer.json`, `ip-black.json`, `ip-white.json` (shipped **empty**, wired per §2) and `cc.json` (engine defaults, not rules). A data-integrity test asserts every rule compiles as RegExp and the deny set matches upstream line counts (converter runs `diff`-style parity check in P1).

**Attribution:** BSD-3 requires the notice to be preserved on redistribution. Ship `vendor/ngx_waf/NOTICE.txt` (BSD-3 license text + source URL) and reference it from `README`-adjacent deps; no other code is copied (patterns only).

## 4. Engine API (`src/waf.js`)

Pure, stateless-per-call module with a compile-once API:

- `loadWafRules(data)` — validate + return compiled rule set.
- `compileMatchers(set)` — `{ target, regex[] }` per class.
- `match(target, matchers)` — first match per class → `{ rule, note, level }` or null.
- `buildIpMatcher(json)` — CIDR IPv4/IPv6 trie-free matcher (prefix parse + bit math) → `{ has, check(ip) }`.
- `ccCheck(ledger, ip, cfg)` — fixed-window counter per IP (`CF-Connecting-IP` via existing `ipKey`), eviction like `throttleBy` (cap ~512), returns `{ blocked, blockRemainingMs }`.
- `wafRequest(request, env)` — the gate sequence below; returns `{ action: 'pass' } | { action: 'block', status, rule }`.

Reuses `ipKey` (`src/ai.js`), `readBounded` (`src/api-util.js`, 33 KB body cap for gate 7 — bodies larger simply skip inspection, avoiding a DoS-via-body-size path).

## 5. Request pipeline — the choke point

Inserted as the **first statement body of `fetch()`** (`src/index.js`), before upload/osint/chat/static dispatch, so **every** request passes identical gates in this fixed order:

1. IP deny (whitelisted IPs bypass everything) → **403**
2. URL path (skip for whitelisted URLs) → **403**
3. Query/args string → **403**
4. Cookie headers → **403**
5. Referer (whitelisted referers bypass deny) → **403**
6. User-Agent (attack-tool pattern set) → **403**
7. POST/PUT body: content-type `text/*|json|form-*|application/x-www-form-urlencoded` readable bodies inspected for SQLi/XSS patterns → **403**
8. CC: per-IP burst over `CC_RATE` (requests/minute, default 100) in a 1-min window → **429**, IP blocked for `CC_BLOCK_MS` (default 30 s).

Block response: strict status (403 default; 429 for CC), minimal styled HTML/plain body, `x-htp-waf-rule: <class>:<note>`, then wrapped by existing `applyResponseSecurity` (CSP/security headers included). `req` mutations happen on a cloned request when reading body (body is clonable via `request.clone()`); Gate 7 runs only on body-carrying methods.

**Wrangler vars:** `SITE_WAF_ENABLED`, `SITE_WAF_BLOCK_STATUS` (default 403), `SITE_WAF_CC_RATE` (req/min, default 100), `SITE_WAF_CC_BLOCK_MS` (default 30000), `SITE_WAF_MONITOR_ONLY` (`0` default; flip to `1` = log + header, never block). Exposed in `--dry-run` output for deploy verification.

## 6. Status API + watchdog page

- `GET /api/waf/status` → JSON (mirrors ngx_waf's rule-type reporting):
  ```json
  { "ok": true, "engine": "ngx_waf-<upstream-sha>-compat", "enabled": true,
    "config": { "blockStatus": 403, "cc": { "ratePerMinute": 100, "blockMs": 30000 }, "monitor": false },
    "rules": { "url": 6, "args": 22, "post": 19, "cookie": 20, "referer": 6, "user-agent": 28,
               "white-url": 0, "white-referer": 0, "ip-black": 0, "ip-white": 0 },
    "counters": { "blocked": N, "cc429": M, "passed": K } }
  ```
- `public/waf.html` — **hidden watchdog page** (no nav link): loads `/api/waf/status`, renders rule counts per class, config, live match counters (polled every 10 s), and runs a client-side self-test that POSTs a sanitized SQLi probe to a `x-htp-waf-test`-gated endpoint expecting the block — proving the pipeline end-to-end without real harm.
- Routes: new branches in the `fetch()` router — `GET /api/waf/status` → `src/waf-api.js` (before static dispatch); `/waf`, `/waf/` → `waf.html` via the existing static pipeline.

## 7. Error handling & edge cases

- Body gate: only readable (cloneable) bodies inspected; `readBounded` oversize → skip gate silently (never 500).
- Worker memory: CC ledger capped + p75 eviction (existing `throttleBy` idiom); no unbounded maps.
- `request.cf` unavailable (dev/unit) → `cfOf`-style safe access; IP falls back to `ipKey` chain.
- Compile failure of a rule at import → fail loudly (throw) so test/dev catches it; never silently drop protection.
- API 500 safety: `wafRequest` wraps its body read in try/catch; any engine exception → `pass` (fail-open for availability) — this is deliberate and mirrors "security must not take down the site".

## 8. Testing

- **Unit** (`tests/waf.unit.test.ts`, network-free): each class has ≥2 attack samples that must match (SQLi strings for args/post/cookie, sqlmap/nikto UA, blocked URL patterns, CIDR v4+v6 black/white incl. prefix edges, CC window/eviction, monitor-mode pass-through, body-gate oversize skip). False-positive guard: the 5 real pages' own assets/URLs/UA must trigger **zero** matches (regression net against the live site's own requests).
- **Integration** (`tests/worker.integration.test.ts` extension): through `wrangler dev`, request with `User-Agent: sqlmap` → expect 403 + `x-htp-waf-rule`; a legit `/`, `/osint/`, `/chat/` page fetch → 200 and no WAF header. No external network.
- Watchdog self-test gated behind `x-htp-waf-test: 1` so the integration suite can assert the pipeline reacts without relying on real attack traffic.

## 9. Implementation order (phases)

1. **P1 data + engine**: converter script (rule files → JSON), `src/waf.js` engine + unit tests.
2. **P2 wire-in**: choke-point insert, status API, watchdog page, wrangler vars.
3. **P3 verify + deploy**: full suite, `--dry-run`, deploy, cache-busted live probes (legit 200s, sqlmap-UA 403, status endpoint JSON, watchdog page renders).