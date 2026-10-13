# htp /lab — AI code generation & cross-language port desk

Date: 2026-09-24
Status: Approved design (pending spec review)
Relates to: htp.sh Cloudflare Worker; follows the WAF port (spec `2026-09-24-htp-waf-port-design.md`).

## Purpose

A public, AI-driven code-generation laboratory on htp.sh. Two modes behind one
static page:

- **Build mode** — describe a page → one self-contained HTML5 file (embedded CSS
  + JS, styled to the htp design language) with a live sandboxed preview.
- **Port mode** — give a spec or a pasted snippet → the *same logic* translated
  into a selected subset of `html5, css, javascript, rust, go, c, python`,
  auto-detected as either a *page* (→ servable per-language scaffolds) or
  *logic* (→ verbatim logic port).

Output is ephemeral (client-side view/copy/download); nothing is persisted on
the server. Public + throttled, same trust model as `/chat`.

## 1. Architecture & routing

- New worker module `src/lab.js` (pure, mirrors `chat.js`): owns the two
  endpoints under `/lab/api/*`, shares `runTextAi`, `throttleBy`, `ipKey` from
  `ai.js` and `applyResponseSecurity` from `security.js`.
- Routed in `route()` (in `src/index.js`) after the `/chat/api/` branch, before
  `serveAssets`; responses get `applyResponseSecurity` + `Server-Timing:
  lab;dur=…` like `/chat`.
- Static assets: `public/lab.html` + `public/js/lab.js`. Add `lab` →
  `lab.html` entry to `CLEAN_ROUTES` (paths `/lab` and `/lab/`; builds/serves
  like the other pages). CSP-compliant: external JS only, page-local inline
  `<style>` allowed (`style-src 'unsafe-inline'`), no inline event handlers.
- **WAF white-url (bundled fix):** add `/chat/api/` and `/lab/api/` to
  `data/waf/white-url.json` (currently empty). Rationale:
  - `POST /lab/api/port` and `/chat/api/ask` receive arbitrary user text; the
    WAF post gate (gate 7) matches patterns like `union select` against the
    decoded JSON body and currently 403s legitimate code prompts — a live bug
    since the WAF deploy.
  - White-url bypasses inspection gates 2–7 only. Per-IP gates stay on:
    ip-black/ip-white (gate 1) and CC (gate 8, 100 req/min).
  - Trade-off documented: these AI paths no longer get URL/args/post/cookie/
    referer/UA pattern inspection. Accepted for AI endpoints that receive
    arbitrary text; CC still bounds abuse. `white-url.json` is editable data;
    the plan pins the two prefixes.

## 2. Endpoints

All `POST`, JSON bodies, `Cache-Control: no-store`. Same `json()` helper shape
as `/chat`.

### `POST /lab/api/build`
- Body: `{ "prompt": string }`.
- Validates: `prompt` present, non-empty string, ≤ 6000 chars (else **413**).
- Throttle ledger `lab:build`, 1 call / 60 s / IP → **429** with
  `{error:'lab rate limit — once per 60 s'}`.
- Runs `runTextAi(env, [...], {max_tokens: 4096})` with the frozen *build*
  system prompt (see §3). Returns 502 on AI failure.
- Response: `{ok:true, ai:true, engine:'workers-ai:'+model, mode:'build',
  html:'<!doctype html>…', meta:{promptChars, ms}}`.
- Output clamp: if the returned HTML exceeds 16 KB, slice to 16 KB, cut back
  to the last `<` boundary if one is present, and append
  `<!-- output truncated -->`.

### `POST /lab/api/port`
- Body: `{ "spec": string, "languages": string[] }`.
- Validates: `spec` 1–6000 chars; `languages` non-empty array, ≤ 6 entries,
  every entry in `['html5','css','javascript','rust','go','c','python']`
  (else **400**).
- Throttle ledger `lab:port`, 1 call / 60 s / IP → **429**.
- Runs the auto-detect classifier (§4) on `spec`:
  - page-spec → *port-page* system prompt: returns a servable scaffold per
    language (HTML5 single-file; JS static-server snippet; Go `net/http`;
    Rust `axum`; Python `FastAPI`; C minimal threaded httpd) all serving the
    same page; html5 always included.
  - logic-spec → *port-logic* system prompt: same logic, idiomatic translation
    per language, no server boilerplate.
- Response: `{ok:true, ai:true, engine:'workers-ai:'+model,
  mode:'port', detected:'page'|'logic', ports:{html5:string, go:string, …},
  meta:{promptChars, ms}}`.
- Output clamp: the whole port call runs at `max_tokens: 4096`; a language
  slot returning empty/near-empty text is dropped from `ports` and the UI shows
  which slots truncated.

Response headers via `applyResponseSecurity`; `Server-Timing` stamped.

## 3. System prompts

Two frozen prompt constants in `src/lab.js`, exported for the length/pinned
test:

- `LAB_BUILD_SYSTEM` — instructs: output ONLY a complete self-contained HTML5
  document `<!doctype html>`; embedded `<style>` + `<script>`; responsive,
  dark htp-like aesthetic (deep background `#0d1117`, near-white text, accent
  purple/cyan); accessible (labels, contrast, keyboard); no external network
  resources; no explanations.
- `LAB_PORT_SYSTEM` — instructs JSON-ish sectioning by language and the
  build-vs-logic detection rule; asks for idomomatic best-practice per target
  (async Rust, `context.Background`-less Go handlers, `match` everywhere,
  etc.), readable, minimal dependencies.

Both keep the assistant "code only" (no prose) so the UI can render blocks.

## 4. Auto-detect classifier (server side, pure, exported)

`detectMode(spec) → 'page' | 'logic'`:

- **page** cues: `<!doctype`, `<html`, `</`, `landing`, `website`, `web page`,
  `hero`, `navbar`/`nav`, `component`, `sidebar`, `footer`, css-class-ish
  tokens.
- **logic** cues: fenced code (``` or `<code>`), `fn `, `function`,
  `def `, `#include`, `loop`, `array`, `algorithm`, `sort`, `parse`,
  backtick spans.
- Tally: strongest signal wins; ties → `page`. Short inputs (< 40 chars) default
  to `page`. Exported purely for unit tests; runs before the AI call in port
  mode, cheap and deterministic. A wrong guess only selects the sub-prompt.

## 5. `/lab/` page UI (client side)

- Two tabs: **Build page** and **Port logic**, plus small copy explaining the
  lab and its rate limit.
- Build tab: textarea prompt + "Generate page" → shows a live iframe preview
  and the generated HTML in a code box; copy + download buttons
  (`download="lab-page.html"`).
  - Preview: `URL.createObjectURL(new Blob([html], {type:'text/html'})` →
    iframe.src. Blob documents carry no inherited CSP → generated inline
    scripts run. Iframe `sandbox="allow-scripts allow-modals"` (no
    same-origin, no top navigation). Generated page errors reported via
    `window.onerror` interception in the lab page (images/heads-up line) is
    best-effort only; primary debug path is "Open in new tab" (real devtools).
- Port tab: textarea spec + six checkboxes (`html5` default-checked) + "Port"
  → tabbed per-language viewer, copy buttons, per-language download
  (`lab-port.<ext>`).
- Shared footer line: error/status, engine id, elapsed ms, truncated marker.
- State: inputs + last result kept in `sessionStorage` (survives reload, never
  leaves the browser); no server-side persistence anywhere.

## 6. Cost & security guardrails

- Throttles: dedicated ledgers `lab:build` / `lab:port`, 1 per 60 s per IP
  (`ipKey`), ledger cap 512 with the same eviction as `THROTTLE_LEDGER_CAP`.
- Inputs: prompt/spec ≤ 6000 chars → 413. `languages` allowlisted, ≤ 6.
- Outputs: `max_tokens: 4096` per call; truncation markers per mode (§2); the
  lab page shows a truncated notice.
- WAF: `/chat/api/` + `/lab/api/` bypass gates 2–7 via white-url (documented);
  ip gates + CC still enforced. No var changes; block stays 403.
- No new secrets/env; same public + throttle model as `/chat`. Prompt is
  user-supplied and passed only to `runTextAi` (no shell/exec anywhere).

## 7. Testing

- **Unit** (`tests/lab.unit.test.ts`): `detectMode` (page/logic/hybrid/short/
  fenced), input validation (missing/oversized prompt, bad language list,
  empty languages), system-prompt constants pinned (non-empty, contain
  required markers, length sane), output-clamp truncation helper.
- **Integration** (`tests/worker.integration.test.ts`, :8787, `wrangler dev`):
  - build happy path → 200, JSON, `ok:true`, `html` starts `<!doctype html`.
  - port happy path → 200, each requested language present in `ports`.
  - prompt > 6000 chars → 413.
  - second call within 60 s → 429.
  - WAF white-url regression: build prompt containing `union select` → 200
    (not 403) while an ordinary `/` request with sqlmap UA still 403s.
  - full suite stays green (76+) — add tests inside the existing describe.
- **Deploy/verify:** `npm run build` (lab.html survives minify), `npm run
  dry-run`, `npm run deploy`, live probes: `/lab/` 200 + renders, generate via
  curl 200, sqlmap-UA still 403 on `/`, `/api/waf/status` counters sane.

## Out of scope (deferred)

- Durable log capture / AI log analysis (subsystem 2).
- Live devtools proxy + request edit/replay (subsystem 3).
- WAF rule pack expansion (subsystem 1).
- Local forge CLI writing into real workspaces (future umbrella phase; needs the
  keyed backend path).