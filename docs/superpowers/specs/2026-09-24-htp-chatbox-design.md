# HTP "/chat" — ZeroBin-styled ephemeral AI chat + structured-text (JSON/XML) parser + keygen

- **Date:** 2026-09-24
- **Status:** Approved (design) — pre-implementation
- **Scope owner:** htp747ebk ("still-firefly-7b67ebk" Worker)
- **References:** GLOBE spec `2026-09-24-htp-osint-globe-design.md`; ZeroBin (sebsauvage) / PrivateBin aesthetic; randomkeygen.com facet.

## 1. Context

The site at `htp.sh` is a static-export Cloudflare Worker (ASSETS + same-origin `/osint/api/*` routes, Workers AI via `env.AI`, default model `@cf/qwen/qwen3.8-27b`). This spec adds a standalone `/chat` page in the ZeroBin/PrivateBin mould: halfdark, minimal, ephemeral — a dumb-pipe server (only the model call), conversation and pastes held only in the user's browser, burn-after-read semantics. AI replies (or any pasted text) containing JSON/XML are auto-parsed and styled into cards/tables/code, with a raw toggle. A randomkeygen-style panel generates passwords/keys/codes client-side (CSPRNG).

## 2. Goals / non-goals

Goals:

- New clean-URL page `/chat` rendered from ASSETS (`public/chat/index.html` + `chat.css` + `chat.js` + `chat-parser.js`), route added to worker clean-route map.
- Real AI chat: `POST /chat/api/ask` reusing the existing Workers AI helper (`runWorkersAi`/`textFromAiOutput`); stateless server (no conversation persisted), bookended by existing-style throttling.
- Ephemeral in-browser history: thread stored in `sessionStorage`; **EAT / NEW PASTE** clears it and burns; **COPY LOG** copies plaintext thread; explicit "this page never stores your chat" notice, matching ZeroBin vibe.
- Dual-mode structured parser (§4): assistant replies AND a standalone **PASTE & STYLE** box parse embedded/full JSON or XML into styled components, RAW toggle always available. Parser is pure client-side; PASTE & STYLE makes zero network calls.
- Keygen panel (§6): randomkeygen-style generators, all `crypto.getRandomValues` client-side.

Non-goals:

- No server-side persistence of chats or pastes (server stateless by design).
- No client-side AES encryption-of-history (decision: plain ephemeral sessionStorage, burn-after-read).
- No accounts, no auth, no streaming (simple request/response).
- No LLM-hallucinated geolocation or OSINT wiring in this page — that's the GLOBE/INTEL subsystem.

## 3. Page layout (public/chat)

- ZeroBin halfdark: near-black background, hard horizontal rules, monospace body, htp accent palette (keep current green/amber matrix motif), muted terminal chrome.
- Header bar `zero:/chat` with an auto-generated room/paste id; buttons: **NEW PASTE / EAT** (clears + burns), **COPY LOG**, **RAW**, and toggle tabs **KEYGEN** and **PASTE & STYLE**.
- Main column: chat thread (user + assistant bubbles, monospace, subtle borders). Bottom composer: textarea, **send**, character counter, engine footer (e.g. `ENGINE: workers-ai:@cf/qwen/qwen3.8-27b`).
- Ephemeral notice strip: "session-only · burn after read · never stored server-side".
- Panels (below or tabbed): KEYGEN and PASTE & STYLE; one visible at a time.

## 4. Chat behavior + structured parser

Worker:

- `POST /chat/api/ask` with `{system?: string, messages: [{role:'user'|'assistant', content:string}]}`. Validates: body JSON, `messages` array 1..20, per-message `content` ≤ ~16 KB, `system` ≤ ~2 KB. Calls Workers AI (text model, default `OSINT_AI_MODEL`) via the shared helper; returns `{ok:true, reply, engine}` or graceful `{ok:false, error, reason}` with `ai:false` facet when the model is unavailable. No conversation store; throttle via the existing ledger pattern keyed to a distinct `chat:ask` bucket (separate from osint routes so neither starves), e.g. 1 req / 30 s / IP. No streaming.
- Route mounted in the worker router (`/chat/api/ask`) and clean-URL `/chat` added; ASSETS serves `public/chat/*`.

Client parser (chat-parser.js) — render pipeline:

1. **Extraction**: scan assistant reply (and paste box input) for fenced blocks (` ```json …``` `, ` ```xml …``` `); if none and the whole trimmed response parses as JSON, treat whole response as one payload.
2. **JSON rendering**: arrays of uniform objects → table; objects → key/value cards; nesting → collapsible groups; scalars → typed badges (str/num/bool/null); `http(s)` strings → sanitized links; dates/ISO → formatted.
3. **XML rendering**: parse with `DOMParser` (text/html or application/xml — never evaluated); render as tag-tree cards: element name header, attributes as meta row, text content escaped; unknown/mixed → `<pre>` fallback.
4. **Raw toggle**: switch original vs rendered; parse errors show inline message with position, never throw.
5. **Safety**: all rendering builds DOM nodes / uses `textContent`; never `innerHTML` for model/paste content; links restricted to `https/http/mailto`; `<script>`/`<iframe>`/`on*` are inert by construction (we synthesize nodes, we never attach parsed markup).

## 5. PASTE & STYLE box

- Textarea + **STYLE** button. Attempt: JSON if trimmed starts with `{`/`[`; else XML via `DOMParser`; else "not structured — raw shown". Renders through the same visualizer with RAW toggle. Zero network (fetch never called). A few inline sample payloads for discoverability (pre-filled).

## 6. Keygen panel (randomkeygen-style, client-side only)

- **Passwords** (length 8–64, charsets toggles), **Activation codes** (`XXXX-XXXX-XXXX-XXXX`), **API keys** (hex 32/64, base64 32, UUID v4), **WPA-PSK** (8–63 printable), **PIN** (4–8 digits).
- All via `crypto.getRandomValues` (no Math.random for keys). Regenerate, copy-to-clipboard, per-section output rows with copy buttons, counters.

## 7. Worker/security details

- Same-origin client only; CSP already covers `connect-src 'self'` — no new entries.
- Throttle ledger pattern reused; no-size-limit bypass; content-type checks on POST JSON.
- No logging of prompt/reply; PII-bearing prompts are the user's own.

## 8. Testing

- Integration (`tests/worker.integration.test.ts`, network-free):
  - `/chat` clean route → 200 HTML (mode text/html).
  - `GET /chat/api/ask` → 405; malformed body → 400; `messages` missing/oversized (> 20 or > 16 KB message) → 400/413; valid shape missing AI binding → `{ok:false, ai:false}` graceful JSON (no network in test).
  - Throttle: second `POST /chat/api/ask` within window → 429.
  - Globe/OSINT tests unaffected (no shared-state regression).
- Parser unit tests (node testable subset): extraction of fenced blocks; JSON array-of-objects → table plan; object → card plan; XML → node plan; escaping (no raw HTML ever) — the pure "render-plan" builders tested without DOM; DOM assembly exercised in browser smoke.
- Browser smoke (agent-browser on dev worker): `/chat` loads; sending a prompt to the real model renders a styled response (JSON case) with RAW toggle working; PASTE & STYLE renders a pasted JSON and a pasted XML sample; keygen generates + copy works; **EAT** clears the thread and sessionStorage.

## 9. Build / deployment

- `scripts/build-money.mjs`: add `public/chat/index.html` to html minify list and `chat.css`/`chat.js`/`chat-parser.js` to the CSS/JS lists.
- Deploy: standard `npx wrangler deploy`; post-deploy checks: `/chat` 200, `/chat/api/ask` 405-on-GET live, browser smoke on `https://htp.sh/chat`.

## 10. Open items / deferred

- Streaming (SSE) responses — defer.

# Notes

## Implementation plan reference

Implementation for both this spec and `2026-09-24-htp-osint-globe-design.md` is split into one or more plans produced by the writing-plans skill. Where a single plan covers both subsystems, this doc is the source of truth for the `/chat` feature and the GLOBE spec for the `/osint` GLOBE feature.