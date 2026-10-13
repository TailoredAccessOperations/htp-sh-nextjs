# Security

What this package defends against, what it does not, and what you need to do
before putting it in front of a real site.

Read this before deploying. The defaults are conservative in some places and
permissive in others, and the difference matters.

---

## Threat model

**In scope.** A single client sending a crafted HTTP request: SQL injection,
shell/RCE and path-traversal payloads in the URI, query, cookies, referer,
user-agent, arbitrary headers, or the body; scanner and fuzzing user-agents;
oversized and slowloris-shaped requests; `Range`-header floods; per-IP request
floods; known-bad IP addresses; browser-level challenge for clients that cannot
be bothered to behave.

**Out of scope, and not addressed here:**

- **Distributed floods.** The rate limiter is per-isolate and in memory. See
  [below](#rate-limiting-is-not-a-ddos-product).
- **Application-layer authn/authz.** This package decides whether to *serve* a
  request, not whether the request is *allowed* to do what it asks. Your routes
  still own that.
- **Anything requiring global state.** No bot-fingerprinting, no JA3/JA4, no
  proof-of-work, no threat-intel feed.
- **TLS, transport, and edge configuration.** HSTS is emitted as a header; it
  does nothing unless the edge actually serves HTTPS.
- **Vulnerability in the origin.** The WAF is not a substitute for patching.

---

## The challenge and its secret

The Under-Attack challenge (gate 3) is the one component that cannot be made to
work without configuration, so it is worth being precise.

**It is disarmed unless `SITE_WAF_SECRET` is set.** This is deliberate. The
original upstream-hosted version shipped a default secret inside the bundle,
which meant anyone could read the source, derive the signing key, and mint a
valid token — a challenge that is trivially bypassed by anyone who looks. This
package removed the fallback.

What "disarmed" means precisely:

- The gate does not fire. Requests are never challenged.
- **Every other gate is completely unaffected.** All 12 others run normally.
- The WAF logs one warning per isolate, so the misconfiguration is visible in
  logs rather than silent.
- `/api/waf/status` reports `challenge.armed: false`.

```bash
wrangler secret put SITE_WAF_SECRET   # openssl rand -base64 32
```

Use a `wrangler secret`, not a `vars` entry — a secret in `wrangler.jsonc` is a
secret in your repository.

The token is `base64url(HMAC-SHA1(secret, "ip:expiry")) + "." + expiry`,
compared in constant time (XOR-accumulate over the signature bytes), valid for
`CHALLENGE_TTL_SEC` = 24 hours, and **bound to the client IP** the engine
judged.
That binding is why the challenge verdict carries `verdict.ip`: if you re-derive
the address in your own glue code you may sign a token against a different IP
than the one that was challenged, which either locks out every client or lets
several share one token.

HMAC-SHA1 is used because that is what the original scheme specified and tokens
are only ever verified by code that already holds the secret. If you are
rewriting this, use SHA-256.

### Modes

- `SITE_WAF_CHALLENGE=auto` *(default)* — challenge only once active bans exceed
  `SITE_WAF_CHALLENGE_THRESHOLD` (100). Sensible default: a normal visitor is
  never challenged, and a site under attack challenges everyone.
- `SITE_WAF_CHALLENGE=1` — always challenge. Expect to challenge your own curl
  commands.
- `SITE_WAF_CHALLENGE=0` — never.

---

## Fail-open

An exception anywhere inside the engine is caught, logged, and the request is
allowed through with `failedOpen: true`.

**This is intentional and it is the right default for a request-path
component.** A WAF that can take your site down is not a defence, it is an
outage with extra steps. A regex catastrophe, a `null` deref in a header edge
case, an OOM on one isolate — none of those should become a 500 for every user.

What you give up: a persistent engine fault degrades to "no filtering" rather
than "blocked". Two things keep that honest:

- `failedOpen` is surfaced on `/api/waf/self-test` and in the counters, so a
  broken engine is *detectable* — run the self-test in monitoring.
- The self-test is in-process, so it exercises your actual rule data and
  actual config without generating external traffic.

If your threat model genuinely cannot accept fail-open, wrap `wafRequest()` and
reject on `failedOpen` — but understand you are choosing availability against
yourself.

---

## Rate limiting is not a DDoS product

The ledger is a `Map` in module scope. That means:

- **Per-isolate.** Cloudflare runs many isolates across many colo points. A
  single attacker is handled by many of them, each with its own count.
- **Per-colo.** Counts do not aggregate globally.
- **Not shared across deploys.** A redeploy empties it.
- **Ephemeral.** Isolate eviction resets it.
- **Bounded.** `trimLedger()` caps the map so a flood cannot grow it without
  limit inside one isolate.

This is a **per-client politeness limiter and a naive-abuse brake**. It stops
the single-IP hammering, the broken scraper, and the accidental loop. It does
not stop a distributed flood, and it is not a substitute for Cloudflare's own
rate-limiting or DDoS protection — use those, and put this in front of your
origin as the layer that understands HTTP semantics.

Two classes, two ledgers: dynamic/API traffic gets the strict budget and the
sliding ban; cacheable assets get a much larger budget, a shorter ban, and
cannot extend a ban. See [ARCHITECTURE.md](ARCHITECTURE.md#why-gate-13-has-two-ledgers).

---

## The control plane is anonymous by default

`GET /api/waf/status` and `GET /api/waf/self-test` require no authentication.
Both are read-only — any other verb gets a 405 — but they are readable by
anyone.

**What is exposed:** the resolved configuration (your rate limits, thresholds,
prompt routes), compiled rule counts, live counters, and the monitor-mode hit
tally. **What is not:** no keys, no secrets, no request bodies, no IPs.

The reasoning: the counters are the input to threshold tuning, and a status page
you cannot see is a status page that cannot help you. That is a defensible
default *for most sites and none of them if you are paranoid*.

If your threat model disagrees, in order of preference:

1. Serve the control plane from a **separate hostname** with access restricted
   at the edge (Cloudflare Access, IP allowlist).
2. Put `requireAuth()` from `src/api-util.js` in front of it, with `API_TOKEN`
   as a `wrangler secret`. It fails closed — unset means 503, never
   unauthenticated access.
3. Do not mount it. Everything works without it; you lose the self-test.

---

## Monitor mode is a free oracle

`SITE_WAF_MONITOR_ONLY=1` makes the engine return `action: 'pass'` plus a
`monitorRule` naming the rule that *would* have fired.

The package exports `WAF_MONITOR_HEADER` (`x-waf-monitor`) but deliberately does
not attach it to responses, because doing so on a live site hands an attacker a
precise, free oracle for tuning evasion. Setting it is your call, and you should
only do it while you are actively measuring. See
[CONFIGURATION.md](CONFIGURATION.md#wiring-up-monitor-mode).

---

## Prompt scoring: a deliberate false-negative

On paths in `SITE_WAF_PROMPT_ROUTES`, body matches are **scored**, not blocked.
The request always passes; the score is recorded as
`x-waf-monitor: post:score:<n>:<rules>`.

This is a real reduction in coverage, accepted on purpose: a site whose users ask
questions about SQL injection will block every one of them otherwise. Bare topic
vocabulary is weighted `1` and attack syntax `3` so the two are distinguishable.

**It is off by default** (`SITE_WAF_PROMPT_ROUTES` is empty). If you turn it on,
you are accepting that prompt-route bodies are inspected but not enforced. Do
not add your login endpoint or your comment endpoint to that list.

---

## What the rules do and do not cover

174 rules, 160 of them generated from
[ngx_waf](https://github.com/ADD-SP/ngx_waf) at the commit pinned in
`WAF_ENGINE`, plus 59 local additions in `LOCAL_RULES`.

**Deliberately not covered:**

- **Obfuscated and encoded payloads beyond one decode pass.** Gate 5 decodes
  once. Double-encoding, mixed case, and unicode confusables are not decoded.
  A second decode pass would catch more and would also manufacture false
  positives and a new DoS vector.
- **Anything in a binary or oversized body.** Non-textual content types and
  bodies over 32 KB are skipped.
- **Stateful attacks.** Cookie-fixation chains, CSRF, and anything requiring
  cross-request correlation. There is no session tracking.
- **Anything semantic.** "Is this query actually malicious?" is not answerable
  by regex, and nothing here pretends otherwise.
- **WAF evasion via a different tool.** A scanner that speaks HTTP/2, uses
  browser-like headers, and paces itself will get through. This is a filter,
  not an identity system.

**The known gap worth knowing about:** the rules are PCRE ported to JavaScript
`RegExp`. A small number of PCRE constructs have no exact JS equivalent (atomic
groups, possessive quantifiers, some lookaround edge cases). Rules using them
either were not ported or behave more loosely than upstream. `npm run check:rules`
verifies the rule *strings* are byte-identical to upstream — it does not verify
semantic equivalence of the compiled regexes.

---

## Optimizer-specific notes

- **The nonce never reaches the client.** The optimizer mints it, tags its
  injected scripts with it, and passes it to the security layer on an internal
  header that is always deleted before delivery. A leaked nonce is a reusable
  nonce.
- **Inlining requires the `ASSETS` binding** and degrades quietly without it.
  Not a security issue, but a silent one.
- **Only self-contained stylesheets are inlined.** A relative `url()` would
  rebase when the stylesheet moves into the document, producing a broken image
  with no error. `cssIsSelfContained()` rejects those.
- **The optimizer rewrites your HTML.** It is a real HTML tokenizer, not a regex
  pile, and raw-text bodies are protected. Still: test it against your actual
  build output before enabling every flag.
- **Transcoding is absent on purpose.** Codecs in a request path is a CVE
  surface. Use Cloudflare Images.

---

## Before you deploy

1. `wrangler secret put SITE_WAF_SECRET`. Confirm `challenge.armed: true` on
   `/api/waf/status`. Without it the challenge is off and you have one fewer
   layer than you think.
2. **Deploy in monitor mode first.** `SITE_WAF_MONITOR_ONLY=1` for a week.
   Watch for legitimate traffic hitting rules. Tune from what you see.
3. **Restrict or remove the control plane** if your threat model requires it.
4. **Understand your rate limits.** 100/min for dynamic traffic, 1200/min for
   assets. If your page makes more than 100 requests to non-asset paths, you will
   ban real users.
5. **Do not put your login, checkout, or comment endpoints in
   `SITE_WAF_PROMPT_ROUTES`.** Scored routes are not enforced.
6. **Confirm the CSP against your real site.** Enable
   `SITE_SECURITY_RES_SECURITY_HEADERS=1` in a non-production environment
   first. The default CSP has no `unsafe-inline` for scripts and will break any
   inline script you have not moved to a nonce or a file.
7. **Run the self-test** and confirm it reports a block:
   `curl -s /api/waf/self-test | jq`
8. **Wire the rule-parity check into CI** (`npm run verify`). It is the thing
   that catches an upstream change silently weakening your coverage.
9. **Confirm `SITE_WAF_ENABLED=0` actually disables the WAF** in your build.
   That is your emergency brake; you want to know it works before you need it.

---

## Reporting a problem

If you find an evasion or a false positive, the useful report includes: the
request (method, path, headers, body), the verdict you got, the verdict you
expected, and the rule id from `x-waf-rule` or `x-waf-monitor`.

For an evasion, please include the gate number. Most real finds are a
pattern-matching gap in a specific rule, and a new rule is a one-line addition
to `LOCAL_RULES` in `scripts/build-waf-rules.mjs` plus
`npm run check:rules`.
