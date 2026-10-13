# Configuration

43 environment variables, all prefixed `SITE_`, all optional. This page lists
every one with its default and why you would change it.

---

## Read this first: the two toggle polarities

The package has **two different conventions** for booleans, and they are
opposite. Getting this backwards is the single easiest way to ship a site with
no security headers while believing you have them.

| Layer | Helper | Default | To turn ON | To turn OFF |
|---|---|---|---|---|
| Optimizer (`SITE_OPT_*`, `SITE_STREAM_SCRIPT`) | `on(v, d)` | **on** | (already on) | `= "0"` |
| Security (`SITE_SECURITY_*`) | `on(env, k)` | **off** | `= "1"` | (already off) |

So `SITE_OPT_INLINE_CSS` is on unless you set it to `"0"`, and
`SITE_SECURITY_RES_SECURITY_HEADERS` is off unless you set it to `"1"`. Both
accept `"1"`/`"0"`; the difference is only in what happens when the variable is
**absent**. `on()` in `src/security.js` is deliberately strict — an unset
security header must never appear "on" by accident.

## And: the empty string is not zero

In `wrangler.jsonc` the natural idiom is to declare every variable and leave the
unused ones as `""`:

```jsonc
{ "vars": { "SITE_WAF_CC_RATE": "", "SITE_WAF_MAX_BODY": "" } }
```

`""` means **unset**, not `0`. A naive `Number("")` is `0`, which is finite, so
the naive parse silently turns `"SITE_WAF_CC_RATE": ""` into a rate limit of
**zero requests per minute** — every request blocked, including your own
homepage. `toInt()` in `src/waf.js` handles this:

```js
function toInt(v, d) {
  if (v === undefined || v === null || v === true || v === false) return d;
  if (typeof v === 'string' && v.trim() === '') return d;
  const n = +v;
  return Number.isFinite(n) ? n : d;
}
```

There is a regression test for it (`wafConfig > treats an EMPTY var as unset,
not as zero`). If you write your own numeric parsing in glue code, do the same.
A real `0` is still honoured where `0` is meaningful — e.g.
`SITE_WAF_CHALLENGE_THRESHOLD=0`.

---

## WAF — enablement and behaviour

| Variable | Default | Notes |
|---|---|---|
| `SITE_WAF_ENABLED` | on | `= "0"` disables the WAF entirely. Your emergency brake. |
| `SITE_WAF_BLOCK_STATUS` | `403` | Any integer 400–599 is accepted; anything else (including a non-numeric value) falls back to 403. Individual gates still override it — the URI gate is always 414, the method gate 405, and so on. |
| `SITE_WAF_MONITOR_ONLY` | off | `= "1"` makes the engine return `action: 'pass'` with a `monitorRule` instead of blocking. Use this to measure false positives against real traffic before enforcing. **The kit does not set the `x-waf-monitor` header for you** — see below. |
| `SITE_WAF_EXTEND_BANS` | on | `= "0"` stops a banned IP's requests from sliding the ban window forward. |
| `SITE_WAF_API_PREFIXES` | `api` | Comma-separated path prefixes always charged to the strict rate-limit budget, regardless of file extension. `api,internal`. |
| `SITE_WAF_PROMPT_ROUTES` | *(empty)* | Comma-separated path prefixes whose bodies are **scored** rather than blocked. See [Prompt scoring](#prompt-scoring). |

### Wiring up monitor mode

In monitor mode the verdict is `{ action: 'pass', monitorRule: '…' }` and the
request proceeds. The header that makes it *visible* is your job — the package
exports `WAF_MONITOR_HEADER` but deliberately does not attach it, so that
monitoring never changes a response you are serving in production:

```js
import { WAF_MONITOR_HEADER } from './edge-kit/src/index.js';

const verdict = await wafRequest(request, env);
let res;
if (verdict.action === 'block') {
  res = wafBlockResponse(verdict.status, verdict.rule);
} else {
  res = await env.ASSETS.fetch(request);
  // Only set this in monitor mode — it tells an attacker which rule they hit.
  if (verdict.monitorRule) res = new Response(res.body, {
    status: res.status, headers: Object.fromEntries([
      ...new Headers(res.headers), [WAF_MONITOR_HEADER]: verdict.monitorRule,
    ]),
  });
}
```

Leave it off when you are not actively measuring. It is a free oracle.

### Rate limiting (gate 13)

Two classes, two ledgers. Defaults come from `data/waf/cc.json`.

| Variable | Default | Notes |
|---|---|---|
| `SITE_WAF_CC_RATE` | `100` | Requests/minute for dynamic/API traffic before a ban. |
| `SITE_WAF_CC_BLOCK_MS` | `30000` | Ban duration for dynamic traffic. |
| `SITE_WAF_CC_ASSET_RATE` | `1200` | Much larger budget for cacheable, edge-served files. |
| `SITE_WAF_CC_ASSET_BLOCK_MS` | `5000` | Shorter ban for assets. |

The asset budget exists because a single page load is ~36 requests and video
playback adds a `Range` request per chunk. Charging those against the API budget
locks whole pages — CSS included — out of the WAF's own control plane. Assets
also never *extend* a ban.

`windowMs` (60 s) is not configurable: it is the sliding-window width, and
changing it changes the meaning of "per minute" in the variable names.

### Structural ceilings (gate 4, 11)

| Variable | Default | Exceeded → |
|---|---|---|
| `SITE_WAF_MAX_HEADERS` | `500` | 431 |
| `SITE_WAF_MAX_URI_LEN` | `2000` | 414 |
| `SITE_WAF_MAX_ARGS` | `1000` | 400 |
| `SITE_WAF_MIN_BODY` | `2` | below this, a body is ignored as noise |
| `SITE_WAF_MAX_BODY` | `1000000` | body inspection skipped, **not** blocked |
| `SITE_WAF_MAX_RANGES` | `100` | 416 |

Two of these are not what they look like:

- **`SITE_WAF_MAX_BODY` skips, it does not block.** Gate 12 inspects at most
  `WAF_BODY_CAP` (32 KB, not configurable) and gives up above that. An oversized
  upload is not an attack. `SITE_WAF_MAX_BODY` is the point below which the body
  is not even worth reading.
- **`SITE_WAF_MAX_URI_LEN` is checked before `SITE_WAF_MAX_ARGS`.** 1000 args is
  roughly 10 KB of query string, well past the 2000-char URI ceiling, so the URI
  gate fires first and the arg gate is mostly reachable via shorter arg names or
  POST bodies. If you are tuning the arg limit, raise the URI limit too or you
  will be reading the wrong number in your logs.

### Challenge (gate 3)

| Variable | Default | Notes |
|---|---|---|
| `SITE_WAF_SECRET` | *(unset)* | **A `wrangler secret`, not a var.** Arms the challenge. |
| `SITE_WAF_CHALLENGE` | `auto` | `1` = always challenge, `0` = never, `auto` = challenge once active bans exceed the threshold. |
| `SITE_WAF_CHALLENGE_THRESHOLD` | `100` | In `auto` mode, how many active bans before challenging everyone. |

Without `SITE_WAF_SECRET` the challenge is **disarmed**, not broken: an unkeyed
challenge is forgeable from source, so the gate stays open and every other gate
is unaffected. The WAF logs one warning per isolate so the misconfiguration is
visible. See [SECURITY.md](SECURITY.md#the-challenge-and-its-secret).

### Prompt scoring

`SITE_WAF_PROMPT_ROUTES` is a comma-separated list of path prefixes whose bodies
are natural-language prompts with no SQL, shell, or filesystem sink behind them
— a `/ask` endpoint, a search box, a comment form. Empty by default.

For those routes gate 12 does not block on the first match. It sums the
`weight` of every matching `post` rule and compares the total against a
threshold. Bare topic vocabulary (`system(`, `java.lang`) is weighted `1`;
attack syntax is weighted `3`. That is what lets a security-focused site discuss
`eval()` without blocking readers who ask about it.

Matched prompt routes always pass; the score is recorded as
`x-waf-monitor: post:score:<n>:<rules>` so you can tune from real traffic. Weights
live in `WEIGHTS` in `scripts/build-waf-rules.mjs` — never edit them in the
generated JSON.

---

## Optimizer

All default-on. Set `"0"` to disable.

| Variable | Default | Notes |
|---|---|---|
| `SITE_OPT_INLINE_CSS` | on | Inline same-origin stylesheets under the size cap. |
| `SITE_OPT_INLINE_CSS_BYTES` | `2048` | Cap for the above. |
| `SITE_OPT_INLINE_JS` | on | Inline same-origin scripts under a nonce. |
| `SITE_OPT_INLINE_JS_BYTES` | `4096` | Cap for the above. |
| `SITE_OPT_INLINE_IMAGES` | on | Inline small images as `data:` URIs. |
| `SITE_OPT_INLINE_IMAGES_CAP` | `2048` | Cap in bytes. |
| `SITE_OPT_CSS_MINIFY` | on | Conservative `text/css` minification. |
| `SITE_OPT_REMOVE_COMMENTS` | on | Strip HTML comments, never inside raw-text elements. |
| `SITE_OPT_COLLAPSE_WS` | on | Collapse inter-tag whitespace. |
| `SITE_OPT_REMOVE_QUOTES` | on | Drop redundant attribute quotes. |
| `SITE_OPT_INSERT_DIMS` | on | Add `width`/`height` to images, to reserve layout space. |
| `SITE_OPT_PRIORITIZE_LCP` | on | `loading="eager"` + `fetchpriority="high"` for the likely LCP image. |
| `SITE_OPT_ADD_HEAD` | on | Emit preconnect / preload / speculation-rules into `<head>`. |
| `SITE_OPT_DEFER_JS` | **off** | `= "1"` adds `defer` to classic scripts. Off by default because it changes execution order — turn it on only if you have checked your scripts do not depend on document order. |
| `SITE_STREAM_SCRIPT` | on | `= "0"` disables the stream-boost video preload/play injection. |
| `PRECONNECT_ORIGINS` | *(empty)* | Comma-separated origins to emit `preconnect`/`dns-prefetch` for, e.g. `https://cdn.example,https://fonts.gstatic.com`. **Not `SITE_`-prefixed** — see below. |

Fixed limits, not configurable: `MAX_HTML_BYTES` (2 MB — larger HTML passes
through untouched), `MAX_PRELOADS` (8), `MAX_PREFETCH_URLS` (10),
`MAX_ASSET_CACHE` (256 entries).

**Inlining needs the `ASSETS` binding.** The optimizer fetches the asset it is
about to inline through `env.ASSETS`. Rename the binding and inlining silently
stops working — it degrades quietly by design, leaving the tag alone.

**Only self-contained stylesheets are inlined.** A relative `url(img/x.png)` in
`/css/s.css` resolves to `/css/img/x.png`, but inlined into `/page` it would
resolve to `/img/x.png` — a silently broken image. `cssIsSelfContained()` in
`src/optimizer.js` rejects any stylesheet with a relative `url()` or an import
at-rule.

---

## Security headers

All default-off. Set `"1"` to enable.

| Variable | Default | Notes |
|---|---|---|
| `SITE_SECURITY_RES_SECURITY_HEADERS` | off | The main switch. Adds HSTS, `nosniff`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, COOP/CORP, CSP. |
| `SITE_SECURITY_RES_STRIP_XPOWEREDBY` | off | Removes `x-powered-by`, `x-aspnet-version`, `x-generator` and friends. Independent of the above. |
| `SITE_SECURITY_CSP` | `DEFAULT_CSP` | Replaces the whole policy. The optimizer's nonce is spliced into `script-src` regardless. |
| `SITE_SECURITY_REQ_TRUE_CLIENT_IP` | off | Adds `True-Client-IP` to the upstream request. |
| `SITE_SECURITY_REQ_REMOVE_VISITOR_IP` | off | Strips visitor-IP headers from the upstream request. Mutually exclusive with the above — setting this one wins. |
| `SITE_SECURITY_REQ_MTLS` | off | Forwards mTLS client-cert headers upstream. |
| `SITE_SECURITY_REQ_LOCATION` | off | Forwards Cloudflare location headers upstream. |
| `SITE_SECURITY_REQ_LEAKED_CHECK` | off | Adds `Exposed-Credential-Check: credential_missing`. |

`DEFAULT_CSP` has **no `unsafe-inline` for scripts** — that is the point of the
nonce handoff. It does allow `style-src 'unsafe-inline'`, because the optimizer
inlines stylesheets into `<style>` tags and a nonce-per-stylesheet scheme is not
worth the complexity. `X-XSS-Protection` is set for legacy agents; modern
browsers ignore it in favour of CSP.

Request-layer variables are applied by `enrichRequest()` *before* you fetch, and
response-layer variables by `applyResponseSecurity()` after. They are
independent — you can strip upstream fingerprinting without adding response
headers.

---

## Variables outside the `SITE_` namespace

Two, because they are not really configuration of this package:

| Variable | Default | Notes |
|---|---|---|
| `PRECONNECT_ORIGINS` | *(empty)* | Comma-separated origins for `preconnect` hints. Read by the optimizer. |
| `API_TOKEN` | *(unset)* | Bearer token for `requireAuth()` in `src/api-util.js`. **A `wrangler secret`.** Fails closed: if unset, protected routes return 503 rather than silently serving unauthenticated. |

`ASSETS` is a binding, not a variable — see
[INTEGRATION.md](INTEGRATION.md#static-assets).

---

## Putting it together

```jsonc
{
  "vars": {
    "SITE_WAF_ENABLED": "1",
    "SITE_WAF_API_PREFIXES": "api",
    "SITE_WAF_PROMPT_ROUTES": "/ask",
    "SITE_WAF_CC_RATE": "120",
    "SITE_WAF_MONITOR_ONLY": "0",

    "SITE_OPT_INLINE_CSS": "1",
    "SITE_OPT_INLINE_JS": "1",
    "SITE_OPT_DEFER_JS": "0",

    "SITE_SECURITY_RES_SECURITY_HEADERS": "1",
    "SITE_SECURITY_RES_STRIP_XPOWEREDBY": "1"
  }
}
```

```bash
wrangler secret put SITE_WAF_SECRET
```

Then confirm what actually took effect — `/api/waf/status` echoes the entire
resolved config, which is the only reliable way to check a var landed:

```bash
curl -s localhost:8787/api/waf/status | jq '.config'
```

## Deploying in two passes

1. **`SITE_WAF_MONITOR_ONLY=1`**, everything else at defaults. Watch
   `x-waf-monitor` on real traffic for a week. Tune thresholds from what you
   see, not from what you expect.
2. **Turn monitoring off.** Raise rate limits and adjust `SITE_WAF_PROMPT_ROUTES`
   if you saw legitimate traffic caught.

See [SECURITY.md](SECURITY.md#before-you-deploy) for the full checklist.
