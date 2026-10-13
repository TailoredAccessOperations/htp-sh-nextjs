# edge-kit

A portable Cloudflare Workers edge layer: **WAF**, **HTML optimizer**, and
**security headers**. No dependencies, no build step, plain ES modules.

Copy `src/` and `data/` into any Workers project and wrap your `fetch` handler.
It is a strict superset of nothing you have to keep in sync — see
[Provenance](#provenance) for exactly what came from where.

```
edge-kit/
  src/            the runtime (13 files, no deps)
  data/waf/       174 rules + config, generated and parity-checked
  scripts/        the only writer of data/waf/*.json
  test/           118 tests
  docs/
```

---

## Quick start

**1. Copy it in.**

```bash
cp -r edge-kit/src edge-kit/data /path/to/your-worker/
```

**2. Wrap your handler.** The full version, with the control plane and
streaming, is in [docs/INTEGRATION.md](docs/INTEGRATION.md). The short version:

```js
import {
  wafRequest, wafBlockResponse, challengePage, challengeSecretFor,
  optimizeResponse, applyResponseSecurity,
} from './src/index.js';

export default {
  async fetch(request, env, ctx) {
    // 1. WAF — before routing, before any expensive work.
    const verdict = await wafRequest(request, env);
    if (verdict.action === 'block') return wafBlockResponse(verdict.status, verdict.rule);
    if (verdict.action === 'challenge') {
      return challengePage({ ip: verdict.ip, secret: challengeSecretFor(env), now: Date.now() });
    }

    // 2. Your app.
    let res = await env.ASSETS.fetch(request);

    // 3. Optimizer, then security headers.
    res = await optimizeResponse(res, request, env);
    return applyResponseSecurity(res, request, env);
  },
};
```

**3. Set the one secret that matters.**

```bash
wrangler secret put SITE_WAF_SECRET
```

Without it every gate still runs, but the Under-Attack challenge stays
**disarmed** (it cannot be signed safely without a key) and the WAF warns once
per isolate. See [docs/SECURITY.md](docs/SECURITY.md#the-challenge-and-its-secret).

**4. Verify.**

```bash
npm run check     # typecheck + 118 tests, no network needed
npm run verify    # the above + upstream rule-parity check (clones ngx_waf)
```

---

## What you get

### WAF — 13 gates, cheap-first

Ordering is the design: every gate that can be decided from a header or the URI
runs before anything that touches the body, because a body read is the only
gate that costs I/O.

| | Gate | Cost | Blocks |
|---|---|---|---|
| 1 | IP allow/deny list | free | allowlist bypasses everything after it |
| 2 | HTTP method allowlist | free | `TRACE`, `CONNECT`, `PUT`, … (405) |
| 3 | Under-Attack challenge | cookie | everything, for a client without a valid token |
| 4 | Request-structure ceilings | free | header/URI/arg-count floods (413) |
| 5 | URL path, raw **and** single-decoded | free | `%2e%2e` traversal, webshells, `.git`, `.env` |
| 6 | Decoded query args | free | SQLi, RCE, SSRF, XSS primitives |
| 7 | Cookie header | free | same, via a cookie |
| 8 | Referer | free | same, via a referer |
| 9 | User-Agent | free | 18 scanner/bot agents |
| 10 | All headers, name-scoped and full scan | free | attacks in header values |
| 11 | `Range` flood filter | free | 100+ segment Range blasts (416) |
| 12 | Body, textual content types only | one capped read | same, in the body |
| 13 | Per-IP rate limit | free | 429, two classes with separate ledgers |

Details, including the exact ceiling values, are in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#the-gate-sequence) and
[docs/CONFIGURATION.md](docs/CONFIGURATION.md).

Notable behaviours:

- **Fail open.** An exception inside the engine logs and allows the request.
  A WAF that can take your site down is an outage, not a defence.
- **In-memory rate limiting.** The ledger lives in the isolate. It is
  per-colo, per-isolate, and resets on eviction — a deliberate trade, not a
  distributed limiter. See [docs/SECURITY.md](docs/SECURITY.md#rate-limiting-is-not-a-ddos-product).
- **Monitor mode.** `SITE_WAF_MONITOR_ONLY=1` makes the engine return
  `action: 'pass'` plus a `monitorRule` instead of blocking, so you can measure
  false positives against real traffic before enforcing. Setting the
  `x-waf-monitor` header is left to you — the kit will not hand a live site a
  free oracle telling attackers which rule they tripped. See
  [CONFIGURATION.md](docs/CONFIGURATION.md#wiring-up-monitor-mode).
- **Prompt scoring instead of blocking.** On AI prompt routes, body matches
  are *scored* (see [rule weights](#rule-weights)) and only trip past a
  threshold — a site that writes about SQL injection should not block readers
  discussing it.

### Optimizer — eight techniques, one pass

Reads the built HTML once, catalogues it in a single regex pass, rewrites, and
only then assembles headers, so every optimization it claims is real.

1. Cache-policy headers (`Cache-Control`, `stale-while-revalidate`)
2. `preconnect` / `dns-prefetch`
3. `Link: …; rel=preload` for render-blocking CSS and JS
4. A real `<script type="speculationrules">` prefetch list
5. `loading="lazy" decoding="async"` below the fold, `eager` for the LCP image
6. Post-load idle DOM cleanup (comment nodes, `.purge-after-load`)
7. Stream-boost injection for video preload/play
8. Body rebuilt as `text/html` with `content-encoding` dropped, so the edge
   re-compresses it

Every technique is individually switchable, and the trace output tags each one
so you can see what actually fired. Transcoding (recompress, resize, sprites,
responsive) is **deliberately absent** — it needs real codecs, which do not
belong in a request path. Use Cloudflare Images for that.

### Security headers

Off by default, because turning them on without reading
[docs/SECURITY.md](docs/SECURITY.md) breaks sites in ways that are annoying to
diagnose. When enabled: HSTS, `nosniff`, `X-Frame-Options: DENY`,
`Referrer-Policy`, a restrictive `Permissions-Policy`, COOP/CORP, fingerprint
header stripping, and a CSP that has **no `unsafe-inline` for scripts** — which
is why the optimizer's injected scripts carry a per-response nonce that the
security layer splices into `script-src`.

---

## Configuration

43 environment variables, all prefixed `SITE_`, all optional. The full table
with defaults and rationale is in
[docs/CONFIGURATION.md](docs/CONFIGURATION.md). Three you will actually touch:

| Var | Default | Why |
|---|---|---|
| `SITE_WAF_ENABLED` | on | `0` disables the WAF entirely. Emergency brake. |
| `SITE_WAF_API_PREFIXES` | `api` | Which path prefixes count as API for rate-limit classing. |
| `SITE_WAF_PROMPT_ROUTES` | *(empty)* | Paths whose bodies are *scored* rather than blocked. |

One parsing rule worth knowing, because it has bitten real deployments:
**a declared-but-empty var means "unset", not zero.** In `wrangler.jsonc` the
idiom is to declare every var and leave unused ones as `""`. A naive numeric
parse turns `"SITE_WAF_CC_RATE": ""` into a rate limit of `0` — which blocks
every request. `toInt()` in `src/waf.js` handles this, and there is a
regression test for it.

---

## Rules

160 rules across the six generated files (174 counting the hand-maintained
`method` and `header` lists), all reproducible from upstream:

```bash
npm run vendor:rules   # git clone --depth 1 ADD-SP/ngx_waf
npm run check:rules    # verify data/waf matches upstream + LOCAL_RULES
npm run rules:build    # regenerate
```

`scripts/build-waf-rules.mjs` is the **only** writer of `data/waf/*.json`, and
`--check` is a CI gate. Upstream rule strings are copied byte-identical.

### Rule weights

Weights exist only on `post`, because `post` is the only file that is *scored*
rather than matched for presence — every other file hard-blocks on first hit
and has no threshold. Each `post` rule carries an explicit numeric `weight`
(`1` or `3`); `scoreBody()` sums the weights of everything that matches and
compares the total against the threshold. Bare topic vocabulary (`system(`,
`java.lang`) is weighted `1` so a security blog can discuss `eval()` without
tripping.

Never edit a weight in the generated JSON. It goes in `WEIGHTS` in
`scripts/build-waf-rules.mjs`.

### Local rules

59 of the 160 generated rules are **not** from upstream — they are local additions in
`LOCAL_RULES`, covering VCS and secret-file paths, server-status endpoints,
WordPress, traversal, shell/RCE primitives, SSRF to cloud metadata, and a
scanner user-agent denylist.

They live in the generator, not in the JSON, on purpose. An earlier version of
the generator overwrote the JSON from upstream alone and **silently deleted all
59** — the kind of quiet security regression that a "generated file" label
invites. The generator now refuses to run if the upstream file length does not
match what it recorded, so an upstream change is a loud error rather than a
renumbered ruleset.

---

## Testing

```bash
npm test           # 118 tests
npm run typecheck  # tsc --noEmit over JSDoc-annotated src/
```

`src/` is plain JavaScript annotated with JSDoc, so `checkJs` gives real type
checking with no build step and no `.d.ts` files to maintain. Two things worth
knowing if you extend the types:

- A line starting with `@` inside a `/** */` block is parsed by TypeScript as a
  JSDoc **tag**. `@import` at the start of a comment line produces a confusing
  `TS1109: Expression expected` pointing at the *next* statement.
- Returned object literals need a `@typedef` (see `WafDecision` in
  `src/waf.js`) or `action` widens to `string` and every caller's narrowing
  silently stops type-checking.

The optimizer's prefix cache is keyed by URL and lives for the isolate, so
tests must use distinct asset paths per case — a real cache hit across two
cases is correct behaviour, not a test bug.

---

## Provenance

`NOTICE` has the full attribution. In short:

- **From [ngx_waf](https://github.com/ADD-SP/ngx_waf) (ADD-SP, BSD-3-Clause):**
  the rule data in `data/waf/*.json`, and the design of the gate sequence. Every
  upstream rule string is byte-identical, as of the commit pinned in
  `WAF_ENGINE` (`src/waf.js`).
- **Original to this package:** the Workers implementation (no C, no nginx, no
  PCRE — rules compile to JavaScript `RegExp`), the 59 local rules, the
  weighting scheme, the entire optimizer, the security-header layer, the
  challenge, and the control plane.

Licensed BSD-3-Clause. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

---

## Documentation

| | |
|---|---|
| [INTEGRATION.md](docs/INTEGRATION.md) | Wiring it into a Worker, control plane, streaming, static assets |
| [CONFIGURATION.md](docs/CONFIGURATION.md) | All 43 `SITE_*` variables, defaults, wrangler setup |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | Gate sequence, optimizer pipeline, rule compilation |
| [SECURITY.md](docs/SECURITY.md) | Threat model, limits, fail-open posture, before-you-deploy checklist |
