# Integration

How to put `edge-kit` in front of a Cloudflare Worker. Assumes you have copied
`src/` and `data/` into your project:

```bash
cp -r /path/to/edge-kit/src /path/to/edge-kit/data .
```

Everything below is plain ES modules — there is no build step, no bundler
config, and no runtime dependency. The only requirement is that your Worker
resolves relative imports, which `wrangler` does by default.

---

## The shape of it

Three layers, in a fixed order, for a reason:

```
request
  │
  ├─ 1. WAF            wafRequest()          cheap, header-only, pre-routing
  │      ├─ block?     wafBlockResponse()    ──────────────► done
  │      └─ challenge? challengePage()       ──────────────► done
  │
  ├─ 2. your app       env.ASSETS.fetch() / your routes
  │
  ├─ 3. optimizer      optimizeResponse()    rewrites HTML, sets cache hints
  │
  └─ 4. security       applyResponseSecurity()  headers + CSP nonce splice
         │
      response
```

**Why this order.** The WAF runs first because every gate except the body gate
is a header or URI comparison — microseconds — and running it before routing
means a hostile request never reaches your handler. The optimizer runs after
your app because it needs the real response. The security layer runs last
because it needs the nonce the optimizer minted.

**Why the security layer must come last.** `optimizeResponse()` mints a
per-response nonce and inlines scripts under it. `applyResponseSecurity()` reads
that nonce off an internal header, deletes the header, and splices
`'nonce-…'` into the CSP's `script-src`. Reversing these two silently produces
a page whose injected scripts are blocked by its own CSP.

---

## Minimal wiring

```js
// src/index.js of your Worker
import {
  wafRequest,
  wafBlockResponse,
  challengePage,
  challengeSecretFor,
  optimizeResponse,
  applyResponseSecurity,
} from './edge-kit/src/index.js';

export default {
  async fetch(request, env, ctx) {
    const verdict = await wafRequest(request, env);

    if (verdict.action === 'block') {
      return wafBlockResponse(verdict.status, verdict.rule);
    }
    if (verdict.action === 'challenge') {
      // `verdict.ip` is the IP the engine actually judged, which may have come
      // from a proxy header — not necessarily the one you would have derived
      // yourself. The challenge token is bound to it, so it must match.
      return challengePage({
        ip: verdict.ip,
        secret: challengeSecretFor(env),
        now: Date.now(),
      });
    }

    const res = await env.ASSETS.fetch(request);
    return applyResponseSecurity(await optimizeResponse(res, request, env), request, env);
  },
};
```

Note that `challengePage` needs the client IP, and that the only trustworthy
source for it is the verdict itself. `wafRequest()` reads the IP through
`ipKey()`, which prefers `CF-Connecting-IP` and falls back through
`X-Forwarded-For` and `True-Client-IP`; re-deriving it in your handler risks
signing a token against a different address than the one that was judged, which
would either lock out every client or let one share another's token.

---

## With the control plane

The control plane is optional but worth mounting — `/api/waf/self-test` proves
the engine actually blocks a crafted hostile request, in-process, with no
external traffic. That is the difference between believing you have a WAF and
knowing you do.

```js
import { handleWafApi, wafRequest, wafBlockResponse, ... } from './edge-kit/src/index.js';

const WAF_API_PREFIXES = ['api'];

export default {
  async fetch(request, env, ctx) {
    // Mount BEFORE the WAF, otherwise the WAF rate-limits your own probes and
    // the status page becomes a self-inflicted 429.
    const api = await handleWafApi(request, env, {
      routes: {
        status: '/api/waf/status',
        selfTest: '/api/waf/self-test',
      },
    });
    if (api) return api;

    const verdict = await wafRequest(request, env);
    // ...
  },
};
```

`handleWafApi` returns `null` when the request is not for one of its routes, so
`if (api) return api;` is the whole dispatch and you can mount it at the very top
of your handler. That contract matters: it returns `null` for unmatched paths
*and* for non-`GET` verbs on paths that are not its own, so mounting it early
cannot 404 your site or 405 your forms. On its own two routes, any verb other
than `GET` gets a 405 — it is read-only by design.

Both routes are anonymous by default — the counters are the input to threshold
tuning, and hiding them from yourself does not help you tune. If your threat
model disagrees, see
[SECURITY.md](SECURITY.md#the-control-plane-is-anonymous-by-default).

---

## `wrangler.jsonc`

```jsonc
{
  "name": "my-site",
  "main": "src/index.js",
  "compatibility_date": "2025-01-01",
  "assets": { "directory": "./public", "binding": "ASSETS" },

  "vars": {
    // ── WAF ────────────────────────────────────────────────────────────────
    "SITE_WAF_ENABLED": "1",
    "SITE_WAF_API_PREFIXES": "api",
    "SITE_WAF_PROMPT_ROUTES": "/ask,/search",
    "SITE_WAF_MONITOR_ONLY": "0",

    // ── Optimizer ──────────────────────────────────────────────────────────
    "SITE_OPT_INLINE_CSS": "1",
    "SITE_OPT_INLINE_JS": "1",
    "SITE_OPT_DEFER_JS": "0",
    "SITE_OPT_PRIORITIZE_LCP": "1",
    "SITE_OPT_INLINE_IMAGES": "1",

    // ── Security headers ───────────────────────────────────────────────────
    "SITE_SECURITY_RES_SECURITY_HEADERS": "1",
    "SITE_SECURITY_RES_STRIP_XPOWEREDBY": "1"
  }
}
```

Then the one secret:

```bash
wrangler secret put SITE_WAF_SECRET
```

A note on the `"SITE_WAF_*": ""` idiom: declaring a var and leaving it `""` means
**unset**, not zero. `toInt()` in `src/waf.js` enforces this. If you ever hand-roll
a numeric parse in your own glue code, do the same — see
[CONFIGURATION.md](CONFIGURATION.md#the-empty-string-is-not-zero).

---

## Static assets

The optimizer's inlining features (`SITE_OPT_INLINE_CSS`, `SITE_OPT_INLINE_JS`,
`SITE_OPT_INLINE_IMAGES`) need to *read* the asset they are about to inline. They
fetch it through `env.ASSETS`, which is why the `assets.binding` in
`wrangler.jsonc` must be named `ASSETS`:

```jsonc
"assets": { "directory": "./public", "binding": "ASSETS" }
```

Rename the binding and inlining silently stops working — `env.ASSETS` is
`undefined`, the fetch throws, and the optimizer falls back to leaving the tag
alone. It degrades quietly by design; check `/api/waf/status` or the trace log
if you expected inlining and got none.

Sizes are capped, and a stylesheet is only inlined if it is **self-contained**
— no relative `url()`, no import at-rules. A relative `url(img/x.png)` in
`/css/s.css` resolves to `/css/img/x.png`, but inlined into `/page` it would
resolve to `/img/x.png`: a silently broken image with no error anywhere. The
`cssIsSelfContained()` guard in `src/optimizer.js` rejects those.

---

## Streaming and large responses

`optimizeResponse()` buffers HTML up to `MAX_HTML_BYTES` (2 MB) and passes
anything larger through untouched. `applyResponseSecurity()` never buffers at
all — it constructs `new Response(response.body, …)`, passing the stream by
reference, so it is safe on media, archives, and anything else binary.

`wafRequest()` reads a request body only for gate 12, only for textual content
types, and only up to `WAF_BODY_CAP` (32 KB). It reads a **clone**, so your
handler still receives an unread body. Bodies over the cap are *skipped*, not
blocked — an oversized upload is not an attack.

If you do not need any of this, the whole layer is optional. The WAF works
without `ASSETS`, and the optimizer is a no-op on non-HTML.

---

## Adding it to a project that already has a WAF or a CSP

The layers are independent:

- **Already have a WAF?** Use only the optimizer and security layers —
  `src/optimizer.js`, `src/security.js`, `src/stream-boost.js`,
  `src/html-pagespeed.js`, `src/image-probe.js`. They import nothing from
  `src/waf.js`.
- **Already have a CSP?** Set `SITE_SECURITY_CSP` to your existing policy and
  leave `SITE_SECURITY_RES_SECURITY_HEADERS` off, or on — the kit *replaces*
  `Content-Security-Policy` with `SITE_SECURITY_CSP` when it is set. The nonce
  splice still happens, so optimizer-injected scripts keep working under your
  policy as long as it has a `script-src` directive.
- **Already set security headers upstream?** `applyResponseSecurity()` is
  idempotent for the headers it manages (it `set`s, not appends), so applying
  it twice is harmless.

---

## Testing your integration

```bash
curl -s localhost:8787/api/waf/self-test | jq
```

`self-test` fires a crafted hostile request through the engine in-process and
reports which gate caught it. If it reports `ok: false`, your rules are not
loaded — check that you copied `data/` and that the import path resolves.

Two more worth checking by hand:

```bash
# A blocked request should be your block status with an x-waf-rule header.
curl -si "localhost:8787/?a=%27%20or%201%3D1--" | head -3

# Legitimate traffic must pass untouched.
curl -si localhost:8787/ | head -3
```

In monitor mode (`SITE_WAF_MONITOR_ONLY=1`) the first returns `200` instead of a
block, with the rule that *would* have fired in `verdict.monitorRule` — which is
how you measure false positives against real traffic before enforcing. Attaching
it as an `x-waf-monitor` response header is your call; see
[CONFIGURATION.md](CONFIGURATION.md#wiring-up-monitor-mode).

---

## Next

- [CONFIGURATION.md](CONFIGURATION.md) — every variable, with defaults
- [ARCHITECTURE.md](ARCHITECTURE.md) — what each gate and each optimization does
- [SECURITY.md](SECURITY.md) — read this before deploying to production
