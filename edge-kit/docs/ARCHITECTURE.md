# Architecture

Three layers, no dependencies, no build step. This page explains what each one
does and why the ordering is what it is.

```
                    ┌──────────────────────────────────────────┐
   request  ───────▶│ waf.js        13 gates, cheap-first       │──block──▶ 403/405/413/414/429/431/416
                    └────────────────────┬─────────────────────┘
                                         │ pass
                    ┌────────────────────▼─────────────────────┐
                    │ your handler      env.ASSETS.fetch(...)   │
                    └────────────────────┬─────────────────────┘
                                         │ Response
                    ┌────────────────────▼─────────────────────┐
                    │ optimizer.js     rewrite, inline, hints  │
                    │ html-pagespeed   tokenizer + filters     │
                    │ image-probe      dims, sniff, strip      │
                    │ stream-boost     video preload injection │
                    └────────────────────┬─────────────────────┘
                                         │ Response (+ x-csp-nonce)
                    ┌────────────────────▼─────────────────────┐
                    │ security.js      headers, CSP, nonce     │
                    └────────────────────┬─────────────────────┘
                                         ▼
                                  response
```

---

## The gate sequence

The governing constraint: **every gate that can be decided from a header or the
URI runs before anything that touches the body.** A body read is the only gate
that costs I/O, so it sits at position 12 of 13.

| # | Gate | Reads | On hit |
|---|---|---|---|
| 1 | IP allow/deny | headers | allowlist bypasses everything after; denylist 403 |
| 2 | Method allowlist | method | 405 |
| 3 | Under-Attack challenge | cookie | challenge page |
| 4 | Structural ceilings | URI, headers | 414 / 431 / 400 |
| 5 | URL path, raw **and** single-decoded | path | 403 |
| 6 | Decoded query args | searchParams | 403 |
| 7 | Cookie header | raw | 403 |
| 8 | Referer | raw | 403 |
| 9 | User-Agent | raw | 403 |
| 10 | All headers | name-scoped + full scan | 403 |
| 11 | `Range` flood filter | `range` header | 416 |
| 12 | Body | one capped clone read | 403, or score-only on prompt routes |
| 13 | Per-IP rate limit | ledger | 429 |

### Why gate 5 decodes as well as matching

Percent-encoding is the oldest WAF bypass there is. `url` is matched raw, then
matched again after a single `decodeURIComponent`, because `%2e%2e%2f` is
invisible to a raw scan and obvious to a decoded one. Only a *single* decode
pass is done — recursive decoding turns benign input into false positives and is
its own denial-of-service vector.

### Why gate 10 scans twice

Once against the rules scoped to a specific header name, then once across every
header value. The first catches an attack in a header you know about; the second
catches one in a header nobody thought to name. Cheap, because both are already
compiled.

### Why gate 11 exists

`Range: bytes=0-1,2-3,4-5,…` repeated a few hundred times is a slowloris
equivalent aimed at *your* media handler. It costs you almost nothing to answer
and is trivial to check, so gate 11 answers it with a 416 before it reaches
routing. Segment cap 100, `Range` header cap 4096 bytes.

### Why gate 12 skips rather than blocks

Bodies over `WAF_BODY_CAP` (32 KB) are **skipped, not blocked**. An oversized
upload is not an attack, and a WAF that 413s every large POST is a WAF you get
switched off. The gate reads a `clone()`, so your handler still receives an
unread body.

### Why gate 13 has two ledgers

A single page load is ~36 requests; video playback adds a `Range` request per
chunk. Charging those against the same budget as your API means a page loading
its own assets bans the client — including the CSS the WAF's own control plane
needs. So assets get a separate, much larger budget and a shorter ban, and they
never *extend* a ban. Dynamic routes keep the strict budget and the sliding ban,
which is where the DoS exposure actually is.

### Fail-open

`wafRequest()` wraps the whole sequence in a `try`/`catch`. An exception inside
the engine logs and returns `{ action: 'pass', failedOpen: true }`.

This is a deliberate availability-over-security choice, and the reasoning is
worth stating plainly: a WAF that can take your site down is not a defence, it
is an outage with extra steps. An engine bug should degrade to "no filtering",
not to "no site". The `failedOpen` flag is visible on `/api/waf/status` and in
the self-test, so a persistent engine fault is not silent.

---

## Rule compilation

`data/waf/*.json` holds rule strings; `compile()` in `src/waf.js` turns them into
`RegExp` objects once, at module load.

```js
const hasInline = r.rule.startsWith('(?i)');
re: new RegExp(r.rule.replace(/^\(\?i\)/, ''), hasInline ? 'i' : '')
```

The port from nginx involves one real impedance mismatch: upstream rules are
PCRE, and PCRE allows a bare leading `(?i)` inline flag that JavaScript's
`RegExp` rejects outright. Rather than rewrite 160 rule strings and break
byte-level parity with upstream, the flag is stripped and re-applied as the JS
`i` flag. **Rule data stays byte-identical to upstream**; the adaptation happens
at compile time. That is what makes `npm run check:rules` a meaningful check
rather than a diff of two hand-maintained copies.

`weight` is carried through compilation onto the matcher, because `scoreBody()`
reads it from there.

### Rule weights

Weights exist only on `post`, because `post` is the only file that is *scored*
rather than matched for presence — every other file hard-blocks on first hit and
has no threshold.

```js
export function scoreBody(text, matchers) {
  let score = 0;
  for (const m of matchers) {
    if (m.re.test(text)) { score += m.weight; /* … */ }
  }
  return { score, hits };
}
```

Bare topic vocabulary (`system(`, `java.lang`) is weighted `1`; attack syntax is
`3`. This exists so a site that writes about SQL injection can serve readers who
ask about it. On a prompt route the score is recorded and the request passes;
nothing blocks on the first match.

### The generator is the only writer

`scripts/build-waf-rules.mjs` produces `data/waf/*.json` and nothing else does.
`--check` verifies the committed JSON still matches, and is a CI gate.

The subtlety is that "matches upstream" is not the same as "matches what is
committed". 59 of the 160 generated rules are local additions, defined in
`LOCAL_RULES` in the generator. An earlier version of the script overwrote the
JSON from upstream alone and silently deleted all 59 — the exact failure mode a
"generated file" label invites, and one that would have quietly removed
traversal, webshell, SSRF and scanner coverage from a live WAF.

The generator now records the upstream line count per file (`UPSTREAM_LINES`)
and **throws** if upstream no longer matches, so an upstream change is a loud
error rather than a silently renumbered ruleset.

---

## Optimizer pipeline

One read, one catalogue pass, one rewrite, then headers. Headers come last
because they must describe what the rewrite actually produced.

```
read (≤ 2 MB)  ──▶ tokenize  ──▶ catalog (1 regex pass)  ──▶ rewrite
                                                              │
        ┌─────────────────────────────────────────────────────┘
        ▼
   inlineExternal()   fetch assets via env.ASSETS, inline what fits
        │
        ├─ preload      Link: …; rel=preload  (skip anything inlined)
        ├─ speculation  <script type="speculationrules">
        ├─ preconnect   from env.PRECONNECT_ORIGINS
        └─ body         idle DOM cleanup + stream-boost, both nonced
        │
        ▼
   headers  Cache-Control / stale-while-revalidate, content-encoding dropped
```

### The tokenizer, and why there is one

`html-pagespeed.js` tokenizes into `text`, `tag`, `comment`, and `rawtext`
segments. `rawtext` is everything between `<script>`/`<style>`/`<pre>`/`<textarea>`.

This exists because the standard approach — a pile of regexes over the HTML
string — corrupts documents. Strip a comment with a regex and you will eventually
strip `<!--` from inside a `<script>`, which is a syntax error in some parsers
and a content mutation in all of them. Segmenting first means a filter can
provably never reach a raw-text body.

### Inlining, and the guard that matters

`inlineExternal()` fetches a candidate through `env.ASSETS` and inlines it if it
is under the size cap. For stylesheets there is one more condition, and it is
not optional:

```js
function cssIsSelfContained(css) {
  if (CSS_IMPORT_RE.test(css)) return false;
  // … reject any relative url() …
}
```

A relative `url(img/x.png)` in `/css/s.css` resolves to `/css/img/x.png`.
Inlined into `/page`, it resolves to `/img/x.png`. The image breaks, with no
error anywhere — not a 404 you will notice in dev, because the request is
simply never made. The earlier guard was a single negative lookahead that only
matched `scheme:`, `#` and `var(`, so plain `url(img/x.png)` passed straight
through. Only absolute URLs, protocol-relative URLs, `data:`, same-document
fragments, and `var()` indirection are considered safe.

### The nonce handoff

The optimizer injects inline `<script>` (idle cleanup, stream-boost,
speculation rules) and inline `<style>`. The CSP has no `unsafe-inline` for
scripts, so those scripts need a per-response nonce.

They get it via a deliberately boring mechanism: the optimizer mints a nonce,
tags its scripts with it, and puts it on the response under an internal header
(`x-csp-nonce`). `applyResponseSecurity()` reads that header, **deletes it**, and
splices `'nonce-…'` into the CSP's `script-src`.

Two properties this buys:

- The optimizer does not need to know the site's CSP, and the security layer
  does not need to know what the optimizer injected. They are decoupled.
- The nonce is on an internal header that is always stripped before delivery.
  A nonce that leaked to the client would be a nonce an attacker could reuse.

`style-src` does keep `'unsafe-inline'`. A nonce-per-stylesheet scheme is real
work for a marginal gain, and the optimizer inlines stylesheets wholesale rather
than per-declaration.

### What is deliberately missing

Transcoding — recompression, format conversion, resizing, sprites, responsive
`srcset` generation — is **not** implemented. It needs real codecs, and codecs do
not belong in a request path: they cost CPU you are already spending on the
request, and every one of them is a new CVE surface. Use Cloudflare Images.

---

## Security layer

`applyResponseSecurity()` is a pure header transform. It constructs
`new Response(response.body, …)`, passing the body **by reference** — it never
buffers — so it is safe on streaming responses, media, and anything binary.

`enrichRequest()` is the request-side counterpart: it strips visitor-IP headers
upstream, or sets `True-Client-IP`, or forwards mTLS and location headers.

The two are independent switches. You can stop leaking your origin stack to
upstream handlers without turning on response headers, which is usually the
lower-risk half.

---

## Shared primitives

`src/shared.js` holds the three things both layers need:

- **`ipKey(request)`** — the client address, preferring `CF-Connecting-IP`, then
  `X-Forwarded-For`, then `True-Client-IP`, falling back to `'anon'`. Takes the
  first entry of a comma list, truncated to 64 chars. The WAF judges the IP it
  computed here, and that same value is what the challenge token gets bound to,
  so re-deriving it in your own glue code risks signing against a different
  address than the one that was judged.
- **`readBounded(response, max)`** — reads under a hard byte cap, returning
  `null` rather than throwing or buffering without limit. Both the body gate and
  the HTML optimizer depend on this never being unbounded.
- **`trimLedger(map, cap)`** — bounds the in-memory rate-limit ledger so a
  distributed flood cannot grow it without limit inside a single isolate.

---

## Testing notes

Two things that will bite you when extending the suite:

- **The asset cache is keyed by URL and lives for the isolate.** Two test cases
  that both stub `/css/s.css` with different content will see the second one hit
  the first one's cache. That is correct behaviour, not a bug — give each case
  its own path.
- **`src/` is plain JS with JSDoc, checked by `checkJs`.** Two sharp edges: a
  comment line starting with `@` is parsed by TypeScript as a JSDoc *tag* (so
  `@import` at the start of a line produces a baffling `TS1109` pointing at the
  *next* statement), and returned object literals need a `@typedef` or their
  string properties widen to `string` and every caller's narrowing silently
  stops type-checking. See `WafDecision` in `src/waf.js`.
